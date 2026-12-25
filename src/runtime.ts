import {
  FrameMissingError,
  ParseError,
  SafetyLimitError,
  TurboLiteError,
} from "./errors.js";
import {
  type InternalNode,
  type ParsedDocument,
  publicNode,
  type StreamAction,
} from "./internal.js";
import { parseDocument, parseStreamResponse, resolveLimits } from "./parser.js";
import { normalizeTagName } from "./tags.js";
import {
  applyStreamAction,
  collectFrames,
  findById,
  replaceFrame,
} from "./tree.js";
import type {
  FormEntry,
  RefreshOptions,
  SubmitOptions,
  TurboLiteFrameSnapshot,
  TurboLiteRuntimeOptions,
  TurboLiteSnapshot,
  VisitOptions,
} from "./types.js";

const STREAM_MEDIA_TYPE = "text/vnd.turbo-stream.html";
const VISIT_MEDIA_TYPE = "application/vnd.turbo-lite.visit+json";
const ROUTER_DOCUMENT_URL = Symbol("TurboLiteRouterDocumentUrl");
const DOCUMENT_MEDIA_TYPES = new Set([
  "application/xhtml+xml",
  "application/xml",
  "text/html",
  "text/xml",
]);

function mediaType(response: Response): string {
  return (
    (response.headers.get("content-type") ?? "")
      .split(";", 1)[0]
      ?.trim()
      .toLowerCase() ?? ""
  );
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "AbortError")
  );
}

function abortError(): Error {
  const error = new Error("The request was aborted");
  error.name = "AbortError";
  return error;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(abortError());
    };
    signal.addEventListener("abort", aborted, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

function asError(error: unknown, url: string): TurboLiteError {
  if (error instanceof TurboLiteError) return error;
  return new TurboLiteError("network", "Turbo Lite request failed", {
    cause: error,
    url,
  });
}

interface RequestTarget {
  frame?: string;
  isRefresh?: boolean;
  method: "get" | "post";
  routeUrl?: string;
}

function requestSlot(frame?: string): string {
  return frame === undefined ? "document" : `frame:${frame}`;
}

type InternalRuntimeOptions = TurboLiteRuntimeOptions & {
  [ROUTER_DOCUMENT_URL]?: string;
};

interface VisitDirective {
  action: "push" | "replace";
  location: string;
}

interface PreparedFrame {
  finalUrl: string;
  generation: number;
  parsed: ParsedDocument;
  src: string;
}

interface PreloadRequest {
  controller: AbortController;
  generation: number;
  promise: Promise<void>;
  src: string;
}

interface FrameRecord extends TurboLiteFrameSnapshot {
  /** The React key of its node, which is new in new markup. */
  readonly key: string;
  /** True while the Frame displays committed content rather than its placeholder. */
  readonly loaded: boolean;
  /** The last GETtable URL committed in this Frame, if any. */
  readonly url?: string;
}

export class TurboLiteRuntime {
  readonly #options: Required<Pick<TurboLiteRuntimeOptions, "fetch">> &
    Omit<TurboLiteRuntimeOptions, "fetch" | "limits"> & {
      limits: ReturnType<typeof resolveLimits>;
    };
  readonly #listeners = new Set<() => void>();
  readonly #requests = new Map<
    string,
    { controller: AbortController; id: number; isRefresh: boolean }
  >();
  /** Running form POSTs, resolved as each finishes so refreshes wait for them. */
  readonly #saves = new Set<Promise<void>>();
  #saveFailureVersion = 0;
  #nextRefresh = 0;
  readonly #refreshWaiters = new Map<string, number>();
  readonly #frameStates = new Map<string, FrameRecord>();
  readonly #preparedFrames = new Map<string, PreparedFrame>();
  readonly #preloadRequests = new Map<string, PreloadRequest>();
  #nextRequest = 0;
  #nextNavigation = 0;
  #activeNavigation: number | undefined;
  readonly #routeDocumentUrl: string | undefined;
  #documentRequestUrl = "";
  #documentGeneration = 0;
  #tree: InternalNode | undefined;
  #snapshot: TurboLiteSnapshot = {
    frames: {},
    pending: false,
    revision: 0,
    tree: undefined,
    url: "",
  };
  #disposed = false;

  constructor(options: TurboLiteRuntimeOptions) {
    this.#routeDocumentUrl = (options as InternalRuntimeOptions)[
      ROUTER_DOCUMENT_URL
    ];
    this.#options = { ...options, limits: resolveLimits(options.limits) };
  }

  getSnapshot = (): TurboLiteSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Load the document owned by a mounted native route. */
  async load(input: string): Promise<void> {
    const documentInput = this.#routeDocumentUrl ?? input;
    let routeUrl: string;
    let documentUrl: string;
    try {
      routeUrl = this.#resolve(input);
      documentUrl = this.#resolve(documentInput);
    } catch (error) {
      this.#report(error, documentInput);
      return;
    }
    if (
      this.#tree !== undefined &&
      routeUrl === this.#snapshot.url &&
      documentUrl === (this.#documentRequestUrl || routeUrl)
    ) {
      return;
    }
    await this.#get(documentUrl, routeUrl === documentUrl ? {} : { routeUrl });
  }

  #emit(): void {
    const frames: Record<string, TurboLiteFrameSnapshot> = {};
    for (const [id, { key: _key, loaded: _loaded, url: _url, ...frame }] of this
      .#frameStates)
      frames[id] = frame;
    const next: TurboLiteSnapshot = {
      frames,
      pending: this.#requests.size > 0 || this.#activeNavigation !== undefined,
      revision: this.#snapshot.revision,
      tree: this.#tree === undefined ? undefined : publicNode(this.#tree),
      url: this.#snapshot.url,
    };
    this.#snapshot = next;
    for (const listener of this.#listeners) listener();
  }

  #report(error: unknown, url: string): void {
    this.#options.onError?.(asError(error, url));
  }

  #resolve(input: string): string {
    const base = this.#snapshot.url || this.#options.baseUrl;
    if (base === undefined) return input;
    let resolved: URL;
    let origin: URL;
    try {
      resolved = new URL(input, base);
      origin = new URL(base);
    } catch (cause) {
      throw new TurboLiteError("http", `Invalid Turbo Lite URL: ${input}`, {
        cause,
        url: input,
      });
    }
    if (resolved.origin !== origin.origin) {
      throw new TurboLiteError(
        "http",
        `Cross-origin Turbo Lite visit is not allowed: ${resolved.href}`,
        { url: resolved.href },
      );
    }
    return resolved.href;
  }

  #responseUrl(response: Response, requestedUrl: string): string {
    const requested = this.#resolve(requestedUrl);
    const finalUrl = this.#resolve(response.url || requested);
    try {
      const requestedParts = new URL(requested);
      const finalParts = new URL(finalUrl);
      if (
        requestedParts.hash !== "" &&
        finalParts.hash === "" &&
        requestedParts.origin === finalParts.origin &&
        requestedParts.pathname === finalParts.pathname &&
        requestedParts.search === finalParts.search
      ) {
        finalParts.hash = requestedParts.hash;
        return finalParts.href;
      }
    } catch {
      // Relative URLs without a configured base have no origin to compare.
    }
    return finalUrl;
  }

  async visit(input: string, options: VisitOptions = {}): Promise<void> {
    let url: string;
    try {
      url = this.#resolve(input);
    } catch (error) {
      this.#report(error, input);
      return;
    }
    if (
      options.frame === undefined &&
      options.history === "none" &&
      this.#tree !== undefined &&
      url === this.#snapshot.url
    ) {
      return;
    }
    const history =
      options.frame === undefined ? (options.history ?? "push") : "none";
    if (
      options.frame === undefined &&
      history !== "none" &&
      this.#options.navigation !== undefined
    ) {
      await this.#navigate(history, url);
      return;
    }
    await this.#get(
      url,
      options.frame === undefined ? {} : { frame: options.frame },
    );
  }

  async refresh({ frame }: RefreshOptions = {}): Promise<void> {
    if (this.#disposed || this.#tree === undefined) return;
    const slot = requestSlot(frame);
    const refreshId = ++this.#nextRefresh;
    this.#refreshWaiters.set(slot, refreshId);
    const generation = this.#documentGeneration;
    const failures = this.#saveFailureVersion;
    try {
      do {
        // A refresh could cancel a form POST or show data from before it.
        while (this.#saves.size > 0) {
          await Promise.all(this.#saves);
          // Keep the form after a failed POST, and the page when it opens another.
          if (
            this.#disposed ||
            generation !== this.#documentGeneration ||
            this.#refreshWaiters.get(slot) !== refreshId ||
            this.#saveFailureVersion !== failures
          ) {
            return;
          }
        }
        if (
          this.#disposed ||
          this.#tree === undefined ||
          generation !== this.#documentGeneration ||
          this.#refreshWaiters.get(slot) !== refreshId ||
          this.#isLoading(frame)
        ) {
          return;
        }
        if (frame === undefined) await this.#refreshPage();
        else await this.#refreshFrame(frame);
        // A form POST that started meanwhile has stopped this refresh.
      } while (
        this.#saves.size > 0 &&
        !this.#disposed &&
        generation === this.#documentGeneration &&
        this.#refreshWaiters.get(slot) === refreshId
      );
    } finally {
      if (this.#refreshWaiters.get(slot) === refreshId)
        this.#refreshWaiters.delete(slot);
    }
  }

  #isLoading(frame: string | undefined): boolean {
    return [requestSlot(frame), requestSlot()].some(
      (slot) => this.#requests.get(slot)?.isRefresh === false,
    );
  }

  async #refreshPage(): Promise<void> {
    const routeUrl = this.#snapshot.url;
    const url = this.#documentRequestUrl || routeUrl;
    await this.#get(url, {
      isRefresh: true,
      ...(routeUrl === url ? {} : { routeUrl }),
    });
  }

  async #refreshFrame(id: string): Promise<void> {
    const pageUrl = this.#documentRequestUrl || this.#snapshot.url;
    const frame = this.#frameStates.get(id);
    if (frame === undefined) {
      this.#report(new FrameMissingError(id, pageUrl), pageUrl);
      return;
    }
    const rawUrl = frame.url ?? frame.src ?? pageUrl;
    let url: string;
    try {
      url = this.#resolve(rawUrl);
    } catch (error) {
      this.#report(error, rawUrl);
      return;
    }
    await this.#get(url, { frame: id, isRefresh: true });
  }

  async submit(options: SubmitOptions): Promise<void> {
    let url: string;
    try {
      url = this.#resolve(options.action || this.#snapshot.url);
    } catch (error) {
      this.#report(error, options.action);
      return;
    }
    const headers: Record<string, string> = {};
    let body: string | undefined;
    if (options.method === "get") {
      headers.Accept =
        options.frame === undefined
          ? this.#options.navigation === undefined
            ? "text/html, application/xhtml+xml"
            : `${VISIT_MEDIA_TYPE}, text/html, application/xhtml+xml`
          : "text/html, application/xhtml+xml";
      const base = this.#options.baseUrl ?? this.#snapshot.url;
      try {
        const parsed = new URL(url, base);
        parsed.search = encodeEntries(options.entries);
        url = parsed.href;
      } catch {
        const query = encodeEntries(options.entries);
        const hashIndex = url.indexOf("#");
        const hash = hashIndex < 0 ? "" : url.slice(hashIndex);
        const withoutHash = hashIndex < 0 ? url : url.slice(0, hashIndex);
        const queryIndex = withoutHash.indexOf("?");
        const path =
          queryIndex < 0 ? withoutHash : withoutHash.slice(0, queryIndex);
        url = `${path}${query === "" ? "" : `?${query}`}${hash}`;
      }
    } else {
      headers.Accept =
        options.frame === undefined && this.#options.navigation !== undefined
          ? `${STREAM_MEDIA_TYPE}, ${VISIT_MEDIA_TYPE}, text/html, application/xhtml+xml`
          : `${STREAM_MEDIA_TYPE}, text/html, application/xhtml+xml`;
      body = encodeEntries(options.entries);
      headers["Content-Type"] =
        "application/x-www-form-urlencoded;charset=UTF-8";
    }
    if (
      options.method === "get" &&
      options.frame === undefined &&
      this.#options.navigation !== undefined
    ) {
      await this.#navigate("push", url);
      return;
    }
    if (options.method === "post") {
      for (const { controller, isRefresh } of this.#requests.values())
        if (isRefresh) controller.abort();
    }
    const shouldRefresh = await this.#request(
      url,
      {
        ...(body === undefined ? {} : { body }),
        headers,
        method: options.method.toUpperCase(),
      },
      {
        ...(options.frame === undefined ? {} : { frame: options.frame }),
        method: options.method,
      },
    );
    if (shouldRefresh) await this.refresh();
  }

  async preloadFrame(frameId: string): Promise<void> {
    if (this.#disposed) return;
    const frame = this.#frameStates.get(frameId);
    if (frame?.src === undefined) {
      this.#report(
        new FrameMissingError(frameId, this.#snapshot.url),
        this.#snapshot.url,
      );
      return;
    }
    if (frame.state === "loaded" || frame.state === "loading") return;
    const prepared = this.#preparedFrames.get(frameId);
    if (
      prepared?.generation === this.#documentGeneration &&
      prepared.src === frame.src
    ) {
      return;
    }
    const active = this.#preloadRequests.get(frameId);
    if (
      active?.generation === this.#documentGeneration &&
      active.src === frame.src
    ) {
      await active.promise;
      return;
    }
    active?.controller.abort();
    const controller = new AbortController();
    const generation = this.#documentGeneration;
    const src = frame.src;
    this.#setFrameState(frameId, "preloading");
    const promise = this.#performPreload(frameId, src, generation, controller);
    this.#preloadRequests.set(frameId, {
      controller,
      generation,
      promise,
      src,
    });
    this.#emit();
    await promise;
  }

  async loadFrame(frameId: string): Promise<void> {
    if (this.#disposed) return;
    let frame = this.#frameStates.get(frameId);
    if (frame?.src === undefined) {
      this.#report(
        new FrameMissingError(frameId, this.#snapshot.url),
        this.#snapshot.url,
      );
      return;
    }
    if (frame.state === "loaded" || frame.state === "loading") return;
    const generation = this.#documentGeneration;
    const src = frame.src;
    const active = this.#preloadRequests.get(frameId);
    if (active !== undefined) await active.promise;
    frame = this.#frameStates.get(frameId);
    if (
      this.#disposed ||
      generation !== this.#documentGeneration ||
      frame?.src !== src
    ) {
      return;
    }
    const prepared = this.#preparedFrames.get(frameId);
    if (
      prepared?.generation === this.#documentGeneration &&
      prepared.src === src
    ) {
      await this.#commitPreparedFrame(frameId, prepared);
      return;
    }
    this.#setFrameState(frameId, "loading");
    this.#emit();
    await this.visit(src, { frame: frameId });
  }

  async #performPreload(
    frameId: string,
    src: string,
    generation: number,
    controller: AbortController,
  ): Promise<void> {
    await Promise.resolve();
    let url = src;
    try {
      url = this.#resolve(src);
      const response = await abortable(
        this.#options.fetch(url, {
          headers: {
            Accept: "text/html, application/xhtml+xml",
            "Turbo-Frame": frameId,
          },
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (!this.#ownsPreload(frameId, generation, src)) return;
      const finalUrl = this.#responseUrl(response, url);
      if (response.status === 204) {
        this.#setFrameState(frameId, "idle");
        return;
      }
      const type = mediaType(response);
      if (!DOCUMENT_MEDIA_TYPES.has(type)) {
        throw new TurboLiteError(
          "media-type",
          `Frame preload requires a document response, received: ${type || "missing"}`,
          { url: finalUrl },
        );
      }
      const parsed = parseDocument(await response.text(), {
        limits: this.#options.limits,
        url: finalUrl,
      });
      if (!this.#ownsPreload(frameId, generation, src)) return;
      const match = findById(parsed.tree, frameId);
      if (
        match === undefined ||
        normalizeTagName(match.node.type) !== "turbo-frame"
      ) {
        throw new FrameMissingError(frameId, finalUrl);
      }
      this.#preparedFrames.set(frameId, { finalUrl, generation, parsed, src });
      this.#setFrameState(frameId, "preloaded");
    } catch (error) {
      if (!isAbort(error) && this.#ownsPreload(frameId, generation, src)) {
        this.#setFrameState(frameId, "idle");
        this.#report(error, url);
      }
    } finally {
      if (this.#ownsPreload(frameId, generation, src)) {
        this.#preloadRequests.delete(frameId);
        this.#emit();
      }
    }
  }

  #ownsPreload(frameId: string, generation: number, src: string): boolean {
    const request = this.#preloadRequests.get(frameId);
    return (
      !this.#disposed &&
      generation === this.#documentGeneration &&
      request?.generation === generation &&
      request.src === src
    );
  }

  async #get(
    url: string,
    target: Omit<RequestTarget, "method">,
  ): Promise<void> {
    const html = "text/html, application/xhtml+xml";
    const Accept =
      target.frame !== undefined || this.#options.navigation === undefined
        ? html
        : `${VISIT_MEDIA_TYPE}, ${html}`;
    const shouldRefresh = await this.#request(
      url,
      { headers: { Accept }, method: "GET" },
      { ...target, method: "get" },
    );
    if (shouldRefresh) await this.refresh();
  }

  /** Returns true when the response asked for a page refresh via Stream. */
  async #request(
    url: string,
    init: RequestInit,
    target: RequestTarget,
  ): Promise<boolean> {
    if (this.#disposed) return false;
    let saveFailed = false;
    let shouldRefresh = false;
    let finishSave: (() => void) | undefined;
    let save: Promise<void> | undefined;
    if (target.method === "post") {
      save = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      this.#saves.add(save);
    }
    const slot = requestSlot(target.frame);
    if (target.frame === undefined) {
      this.#requests.get(slot)?.controller.abort();
    } else {
      this.#requests.get(slot)?.controller.abort();
      this.#preloadRequests.get(target.frame)?.controller.abort();
      this.#preloadRequests.delete(target.frame);
      this.#preparedFrames.delete(target.frame);
      this.#setFrameState(target.frame, "loading");
    }
    const generation = this.#documentGeneration;
    const frameKey =
      target.frame === undefined
        ? undefined
        : this.#frameStates.get(target.frame)?.key;
    const id = ++this.#nextRequest;
    const controller = new AbortController();
    const isRefresh = target.isRefresh === true;
    this.#requests.set(slot, { controller, id, isRefresh });
    this.#emit();

    try {
      const headers = new Headers(init.headers);
      if (target.frame !== undefined) headers.set("Turbo-Frame", target.frame);
      const response = await abortable(
        this.#options.fetch(url, {
          ...init,
          headers,
          redirect: "follow",
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (!this.#owns(slot, id, generation)) return false;
      if (
        target.method === "post" &&
        (response.status >= 400 || mediaType(response) === VISIT_MEDIA_TYPE)
      ) {
        saveFailed = true;
      }
      shouldRefresh = await this.#applyResponse(response, url, target, () =>
        this.#owns(slot, id, generation),
      );
    } catch (error) {
      if (!isAbort(error) && this.#owns(slot, id, generation)) {
        if (target.method === "post") saveFailed = true;
        this.#report(error, url);
      }
    } finally {
      if (this.#requests.get(slot)?.id === id) {
        this.#requests.delete(slot);
        const frame = this.#frameStates.get(target.frame ?? "");
        if (frame?.state === "loading")
          this.#setFrameState(frame.id, frame.loaded ? "loaded" : "idle");
        this.#emit();
        if (target.frame === undefined) {
          this.#scheduleEagerFrames();
        } else if (
          frame !== undefined &&
          frame.key !== frameKey &&
          !frame.loaded &&
          frame.loading === "eager" &&
          frame.src !== undefined
        ) {
          // Reload only this Frame when it was redrawn while its own request ran.
          void this.loadFrame(frame.id);
        }
      }
      if (save !== undefined) {
        if (saveFailed) this.#saveFailureVersion++;
        this.#saves.delete(save);
        finishSave?.();
      }
    }
    return shouldRefresh;
  }

  #owns(slot: string, id: number, generation: number): boolean {
    const request = this.#requests.get(slot);
    return (
      !this.#disposed &&
      generation === this.#documentGeneration &&
      request?.id === id &&
      !request.controller.signal.aborted
    );
  }

  async #applyResponse(
    response: Response,
    requestedUrl: string,
    target: RequestTarget,
    ownsRequest: () => boolean,
  ): Promise<boolean> {
    const finalUrl = this.#responseUrl(response, requestedUrl);
    if (
      target.frame === undefined &&
      target.method === "post" &&
      this.#options.navigation !== undefined &&
      (response.redirected || !sameDocumentUrl(finalUrl, requestedUrl))
    ) {
      throw new TurboLiteError(
        "http",
        `A followed unsafe-form redirect cannot be applied safely; negotiate ${VISIT_MEDIA_TYPE}`,
        { url: finalUrl },
      );
    }
    if (response.status === 204) {
      if (
        target.frame === undefined &&
        target.method === "get" &&
        target.isRefresh !== true &&
        this.#options.navigation !== undefined
      ) {
        throw new TurboLiteError(
          "http",
          "A route-owned top-level GET requires a document or visit directive, not 204",
          { url: finalUrl },
        );
      }
      return false;
    }
    const type = mediaType(response);
    if (
      type !== STREAM_MEDIA_TYPE &&
      type !== VISIT_MEDIA_TYPE &&
      !DOCUMENT_MEDIA_TYPES.has(type)
    ) {
      throw new TurboLiteError(
        "media-type",
        `Unsupported Turbo response media type: ${type || "missing"}`,
        { url: finalUrl },
      );
    }
    const markup = await response.text();
    if (!ownsRequest()) return false;

    if (type === VISIT_MEDIA_TYPE) {
      if (
        target.frame !== undefined ||
        !response.ok ||
        response.redirected ||
        !sameDocumentUrl(finalUrl, requestedUrl)
      ) {
        throw new TurboLiteError(
          "http",
          "Turbo Lite visit directives require a direct successful top-level response",
          { url: finalUrl },
        );
      }
      const directive = this.#parseVisitDirective(
        markup,
        target.routeUrl ?? finalUrl,
        target.method === "get" ? "replace" : "push",
        target.method === "get" ? "replace" : undefined,
      );
      if (
        target.method === "get" &&
        sameDocumentUrl(directive.location, target.routeUrl ?? finalUrl)
      ) {
        throw new TurboLiteError(
          "http",
          "A top-level GET visit directive cannot replace the route with itself",
          { url: finalUrl },
        );
      }
      await this.#navigate(directive.action, directive.location);
      return false;
    }

    if (type === STREAM_MEDIA_TYPE) {
      if (
        target.frame === undefined &&
        target.method === "get" &&
        this.#options.navigation !== undefined
      ) {
        throw new TurboLiteError(
          "media-type",
          "A route-owned top-level GET cannot apply a Turbo Stream to the previous native route",
          { url: finalUrl },
        );
      }
      const streams = parseStreamResponse(markup, {
        limits: this.#options.limits,
        url: finalUrl,
      });
      return this.#applyStreams(streams, finalUrl);
    }

    if (
      target.frame === undefined &&
      target.method === "get" &&
      this.#options.navigation !== undefined &&
      (response.redirected || finalUrl !== requestedUrl)
    ) {
      throw new TurboLiteError(
        "http",
        `A top-level GET redirect cannot commit a document before native route replacement; negotiate ${VISIT_MEDIA_TYPE}`,
        { url: finalUrl },
      );
    }

    const parsed = parseDocument(markup, {
      limits: this.#options.limits,
      url: finalUrl,
    });
    if (target.frame !== undefined) {
      if (this.#tree === undefined) {
        throw new FrameMissingError(target.frame, finalUrl);
      }
      const replaced = replaceFrame(this.#tree, parsed.tree, target.frame);
      if (replaced === undefined)
        throw new FrameMissingError(target.frame, finalUrl);
      this.#tree = replaced;
      this.#syncFrames();
      // The URL of a form POST cannot be loaded again, but that of its redirect can.
      const canLoad =
        target.method === "get" ||
        response.redirected ||
        !sameDocumentUrl(finalUrl, requestedUrl);
      this.#setFrameState(
        target.frame,
        "loaded",
        canLoad ? finalUrl : undefined,
      );
      this.#snapshot = {
        ...this.#snapshot,
        revision: this.#snapshot.revision + 1,
      };
      this.#emit();
      const shouldRefresh = this.#applyStreams(parsed.streams, finalUrl);
      if (ownsRequest()) this.#scheduleEagerFrames(target.frame);
      return shouldRefresh;
    }
    if (target.method === "post") {
      if (response.status < 400) {
        if (this.#options.navigation !== undefined) {
          throw new TurboLiteError(
            "http",
            `A successful top-level POST must return a Turbo Stream, 204, or ${VISIT_MEDIA_TYPE}`,
            { url: finalUrl },
          );
        }
        return this.#commitDocument(parsed, finalUrl, true);
      }
      const sourceUrl = this.#snapshot.url || requestedUrl;
      return this.#commitDocument(parsed, sourceUrl, true);
    }
    return this.#commitDocument(
      parsed,
      target.routeUrl ?? finalUrl,
      true,
      finalUrl,
    );
  }

  #parseVisitDirective(
    markup: string,
    responseUrl: string,
    defaultAction: VisitDirective["action"],
    onlyAction?: VisitDirective["action"],
  ): VisitDirective {
    if (
      new TextEncoder().encode(markup).byteLength >
      this.#options.limits.responseBytes
    ) {
      throw new SafetyLimitError(
        "responseBytes",
        `Turbo Lite response exceeds ${this.#options.limits.responseBytes} UTF-8 bytes`,
        responseUrl,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(markup);
    } catch (cause) {
      throw new ParseError("Turbo Lite visit directive is not valid JSON", {
        cause,
        url: responseUrl,
      });
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ParseError(
        'Turbo Lite visit directive requires { "location": string, "action"?: "push" | "replace" }',
        { url: responseUrl },
      );
    }
    const candidate = value as Record<string, unknown>;
    const action = candidate.action;
    const locationValue = candidate.location;
    if (
      Object.keys(candidate).some(
        (key) => key !== "location" && key !== "action",
      ) ||
      typeof locationValue !== "string" ||
      locationValue.trim() === "" ||
      (action !== undefined && action !== "push" && action !== "replace") ||
      (onlyAction !== undefined &&
        action !== undefined &&
        action !== onlyAction)
    ) {
      throw new ParseError(
        'Turbo Lite visit directive requires { "location": string, "action"?: "push" | "replace" }',
        { url: responseUrl },
      );
    }
    let location: string;
    try {
      location = new URL(locationValue, responseUrl).href;
    } catch (cause) {
      throw new TurboLiteError(
        "http",
        `Invalid Turbo Lite visit location: ${locationValue}`,
        { cause, url: responseUrl },
      );
    }
    location = this.#resolve(location);
    return {
      action:
        action === "push" || action === "replace" ? action : defaultAction,
      location,
    };
  }

  async #navigate(action: "push" | "replace", url: string): Promise<void> {
    if (this.#disposed || this.#activeNavigation !== undefined) return;
    if (this.#options.navigation === undefined) {
      this.#report(
        new TurboLiteError(
          "http",
          "Turbo Lite received a visit directive without a navigation adapter",
          { url },
        ),
        url,
      );
      return;
    }
    const id = ++this.#nextNavigation;
    this.#activeNavigation = id;
    this.#emit();
    try {
      await this.#options.navigation[action](url);
    } catch (cause) {
      if (!this.#disposed && this.#activeNavigation === id) {
        this.#report(
          new TurboLiteError(
            "network",
            `Turbo Lite navigation ${action} failed`,
            { cause, url },
          ),
          url,
        );
      }
    } finally {
      if (this.#activeNavigation === id) {
        this.#activeNavigation = undefined;
        if (!this.#disposed) this.#emit();
      }
    }
  }

  #commitDocument(
    parsed: ParsedDocument,
    url: string,
    keepCurrentDocumentRequest = false,
    documentRequestUrl?: string,
  ): boolean {
    this.#documentGeneration++;
    for (const [slot, request] of this.#requests) {
      if (keepCurrentDocumentRequest && slot === "document") continue;
      request.controller.abort();
      this.#requests.delete(slot);
    }
    for (const request of this.#preloadRequests.values())
      request.controller.abort();
    this.#preloadRequests.clear();
    this.#preparedFrames.clear();
    this.#frameStates.clear();
    this.#tree = parsed.tree;
    if (documentRequestUrl !== undefined)
      this.#documentRequestUrl = documentRequestUrl;
    this.#syncFrames();
    this.#snapshot = {
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
      url,
    };
    this.#emit();
    const shouldRefresh = this.#applyStreams(parsed.streams, url);
    this.#scheduleEagerFrames();
    return shouldRefresh;
  }

  #applyStreams(streams: readonly StreamAction[], url: string): boolean {
    if (streams.length === 0) return false;
    if (this.#tree === undefined) {
      throw new ParseError(
        "Cannot apply Turbo Streams before a document commits",
        {
          url,
        },
      );
    }
    let tree = this.#tree;
    let changed = false;
    let refresh = false;
    for (const stream of streams) {
      try {
        const result = applyStreamAction(tree, stream, url);
        if (result.diagnostic !== undefined)
          this.#report(result.diagnostic, url);
        if (result.tree !== tree) changed = true;
        tree = result.tree;
        refresh ||= result.refresh;
      } catch (error) {
        this.#report(error, url);
      }
    }
    if (changed) {
      this.#tree = tree;
      this.#syncFrames();
      this.#snapshot = {
        ...this.#snapshot,
        revision: this.#snapshot.revision + 1,
      };
      this.#emit();
    }
    if (changed) this.#scheduleEagerFrames();
    return refresh;
  }

  async #commitPreparedFrame(
    frameId: string,
    prepared: PreparedFrame,
  ): Promise<void> {
    if (
      this.#tree === undefined ||
      prepared.generation !== this.#documentGeneration
    ) {
      return;
    }
    const replaced = replaceFrame(this.#tree, prepared.parsed.tree, frameId);
    if (replaced === undefined) {
      this.#report(
        new FrameMissingError(frameId, prepared.finalUrl),
        prepared.finalUrl,
      );
      return;
    }
    this.#preparedFrames.delete(frameId);
    this.#tree = replaced;
    this.#syncFrames();
    this.#setFrameState(frameId, "loaded", prepared.finalUrl);
    this.#snapshot = {
      ...this.#snapshot,
      revision: this.#snapshot.revision + 1,
    };
    this.#emit();
    const shouldRefresh = this.#applyStreams(
      prepared.parsed.streams,
      prepared.finalUrl,
    );
    this.#scheduleEagerFrames(frameId);
    if (shouldRefresh) await this.refresh();
  }

  #syncFrames(): void {
    const next = new Map<string, FrameRecord>();
    if (this.#tree !== undefined) {
      for (const frame of collectFrames(this.#tree)) {
        const current = this.#frameStates.get(frame.id);
        const isSame =
          current !== undefined &&
          current.src === frame.src &&
          current.loading === frame.loading;
        if (isSame && current.key === frame.key) {
          next.set(frame.id, current);
        } else if (isSame && current.state !== "loaded") {
          // New markup has only the placeholder unless the Frame has no src.
          next.set(frame.id, {
            ...frame,
            loaded: frame.src === undefined,
            state: current.state,
          });
        } else {
          if (current !== undefined) {
            const slot = requestSlot(frame.id);
            this.#requests.get(slot)?.controller.abort();
            this.#requests.delete(slot);
            this.#preloadRequests.get(frame.id)?.controller.abort();
            this.#preloadRequests.delete(frame.id);
          }
          next.set(frame.id, {
            ...frame,
            loaded: frame.src === undefined,
            state: frame.src === undefined ? "loaded" : "idle",
          });
          this.#preparedFrames.delete(frame.id);
        }
      }
    }
    for (const [id] of this.#frameStates) {
      if (next.has(id)) continue;
      const slot = requestSlot(id);
      this.#requests.get(slot)?.controller.abort();
      this.#requests.delete(slot);
      this.#preloadRequests.get(id)?.controller.abort();
      this.#preloadRequests.delete(id);
      this.#preparedFrames.delete(id);
    }
    this.#frameStates.clear();
    for (const [id, frame] of next) this.#frameStates.set(id, frame);
  }

  #setFrameState(
    frameId: string,
    state: TurboLiteFrameSnapshot["state"],
    url?: string,
  ): void {
    const frame = this.#frameStates.get(frameId);
    if (frame !== undefined)
      this.#frameStates.set(frameId, {
        ...frame,
        loaded: state === "loaded" ? true : frame.loaded,
        state,
        ...(url === undefined ? {} : { url }),
      });
  }

  #scheduleEagerFrames(excludedFrame?: string): void {
    for (const frame of this.#frameStates.values()) {
      if (
        frame.id === excludedFrame ||
        frame.loading !== "eager" ||
        frame.src === undefined ||
        frame.state !== "idle"
      ) {
        continue;
      }
      void this.loadFrame(frame.id);
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#activeNavigation = undefined;
    for (const request of this.#requests.values()) request.controller.abort();
    for (const request of this.#preloadRequests.values())
      request.controller.abort();
    this.#requests.clear();
    this.#refreshWaiters.clear();
    this.#preloadRequests.clear();
    this.#preparedFrames.clear();
    this.#listeners.clear();
  }
}

/** Internal factory used by first-party route bindings with a separate GET URL. */
export function createTurboLiteRouterRuntime(
  options: TurboLiteRuntimeOptions,
  documentUrl: string | undefined,
): TurboLiteRuntime {
  if (documentUrl === undefined) return new TurboLiteRuntime(options);
  return new TurboLiteRuntime({
    ...options,
    [ROUTER_DOCUMENT_URL]: documentUrl,
  } as InternalRuntimeOptions);
}

function encodeEntries(entries: readonly FormEntry[]): string {
  const params = new URLSearchParams();
  for (const [name, value] of entries) params.append(name, value);
  return params.toString();
}

function sameDocumentUrl(first: string, second: string): boolean {
  try {
    const left = new URL(first);
    const right = new URL(second);
    return (
      left.origin === right.origin &&
      left.pathname === right.pathname &&
      left.search === right.search
    );
  } catch {
    return first.split("#", 1)[0] === second.split("#", 1)[0];
  }
}
