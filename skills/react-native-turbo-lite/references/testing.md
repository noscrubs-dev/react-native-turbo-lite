# Testing and release evidence

Read this reference when adding tests, reviewing an adoption, diagnosing a
failure, or claiming a release is ready.

## Separate the layers

1. **Rails contract tests** prove media types, XML shape, unique IDs, matching
   Frame responses, validation documents, and Stream ordering.
2. **Native component tests** prove mapped component props, accessibility,
   hook wiring, pending states, and host error UI.
3. **Runtime/integration tests** prove cancellation, latest-request-wins,
   navigation semantics, Frame targeting/preload, form encoding, and Stream
   mutations.
4. **Packed-package E2E** proves the public registry boundary, Expo/React Native
   bundling, release APK, router Back behavior, native input, and accessibility
   selectors.

Do not replace one layer with another. A mocked React test does not prove the
Rails response, and a device screenshot does not prove cancellation races.

## Minimum adoption matrix

| Behavior | Required proof |
| --- | --- |
| Initial screen | One fetch; no native push/replace |
| Fallback | Shows until the first document, not on a refresh; the host error UI replaces it after a failed first load |
| User link | One push before fetch; destination GETs once; native Back returns to the retained source |
| Router bindings | Expo Router, React Navigation, and React Router use only public router state and URL-only entries |
| Expo document prefix | Visible URL, push/replace, Back, links, forms, and Frames omit the prefix; mount and refresh GET the prefixed path with repeated query and hash intact |
| Native GET redirect | Direct replace directive; canonical route GETs once; followed document fails closed |
| Refresh | Current document reloads in place; no duplicate Back entry |
| Refresh and save | A refresh never cancels a form POST; it loads after it, and not after one that fails or opens another page |
| Frame refresh | The last URL of the Frame loads again, also after a redirected form, else its `src`; never a POST URL |
| Button value | `submit({ name, value })` sends the value after the fields, once; a value set in the same event is sent |
| Eager Frame | Automatic request with matching `Turbo-Frame` header |
| Nested Frame | After its outer Frame or section is replaced, an eager Frame loads again and a lazy one loads at the next `load()` |
| Lazy Frame | No request before visibility; load after visibility |
| Preload | UI/history unchanged; later load makes no second request |
| GET form | Ordered fields replace the action query; full document pushes |
| POST form | URL-encoded body; 422 stays on source; Stream applies; valid visit directive navigates; followed redirect fails closed |
| Stream siblings | Source order and partial-failure behavior |
| Unknown wrapper/leaf | Children fallback and monitored typed error |
| Failure | Last committed UI remains; host error signal appears |
| Race | Older document or Frame response cannot overwrite newer work |

## Test the package users install

For the release example and native E2E:

1. Build the package.
2. Create the package tarball with `bun pm pack`.
3. Install that tarball into the example app. Avoid `file:..` symlinks, which
   can create duplicate React copies and conceal package-boundary defects.
4. Generate native projects from a clean Expo prebuild.
5. Build a release APK/IPA, install it, and run native automation.

Selectors should use stable accessibility labels or test IDs. Test behavior,
not debug-only state text. For push semantics, prove that a user visit can go
Back with URL/document equality and retained source state. Count requests to
prove the source does not prefetch and the destination issues exactly one GET.
Prove malformed and cross-origin visit directives do not change history. For
lazy preload, prove the placeholder remains until load and that the request
count stays unchanged on commit.

## Diagnosing failures

Classify the failure before editing:

- **Blank or stale UI:** inspect `onError`, media type, parser error, duplicate
  IDs, adapter identity churn, and request ownership.
- **Back broken:** compare route mount, user push, visit-directive replace, and
  Frame history behavior separately. Confirm ordinary navigation uses the
  first-party binding's `push` path and never commits into the source runtime.
- **Frame unchanged:** verify the request header, exact response Frame ID,
  current document generation, and visibility/load callback.
- **Double request:** check router route remounts, followed unsafe redirects,
  eager plus manual Frame load, preload identity, and Provider value stability.
- **Form missing values:** ensure fields are inside the intended form boundary
  and preserve repeated names/order.
- **Device-only failure:** test the packed package, React singleton resolution,
  release bundling, native safe-area/keyboard behavior, and accessibility tree.

Do not patch an assertion until the current screenshot, hierarchy, request log,
or runtime snapshot proves whether the product or the test is wrong.

## Release claim

A release-ready claim should name:

- the exact commit and package version;
- unit/integration results and coverage thresholds;
- package contents and tarball size;
- dependency audit result;
- packed-package native E2E result and runner/device;
- registry version, integrity/signature, and provenance after publish.

Keep host-specific routes, credentials, tenancy, and app rollout outside the
independent package release boundary unless the release explicitly includes an
adopter migration.
