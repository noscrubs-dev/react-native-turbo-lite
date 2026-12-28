# Protocol and component patterns

Read this reference when authoring Rails markup, native mapped components,
Frames, forms, Streams, or failure handling.

## Native link

The protocol element is a transparent boundary. Put the interactive native
component inside it:

```xml
<a href="/orders/42"><LinkButton label="Open order" /></a>
```

```tsx
function LinkButton({ label }: { label: string }) {
  const { follow, pending } = useTurboLiteLink()
  return <Button title={label} disabled={pending} onPress={follow} />
}
```

Inside a Frame, links target the nearest Frame by default. Use
`data-turbo-frame="_top"` for a full-document visit, or a specific Frame ID for
an exact target.

## Forms

```xml
<form action="/orders" method="post">
  <NativeField name="notes" label="Notes" />
  <NativeSubmit label="Save" />
</form>
```

```tsx
function NativeField({ name, label }: { name: string; label: string }) {
  const field = useTurboLiteField(name)
  return (
    <TextInput
      accessibilityLabel={label}
      value={field.value}
      onChangeText={field.setValue}
    />
  )
}

function NativeSubmit({ label }: { label: string }) {
  const { submit, pending, submission } = useTurboLiteForm()
  return <Button title={label} disabled={pending} onPress={submit} />
}
```

GET fields replace the form action's existing query with the submitted query,
matching browser form behavior. POST uses
`application/x-www-form-urlencoded`; ordered and repeated fields are preserved.
Files, multipart data, camera values, and payment objects stay host-owned.

`pending` belongs only to the enclosing form. While it is true, `submission`
contains a frozen snapshot of that request's action, method, ordered entries,
and optional Frame target. Later field edits cannot change it. The snapshot
clears when that submission succeeds, fails, or is cancelled; unrelated Frame
or form requests do not toggle it.

To send one more value with a tap, as an HTML button with a `name` does, pass it to
`submit()`. It goes after the fields and is not kept:

```tsx
<Pressable onPress={() => form.submit({ name: "tip", value: 0 })} />
```

`setValue()` counts at once, so set a value and submit in the same event. Do not add
a timer, an effect, or a hidden field for that.

## Frames

Every Frame needs a unique non-empty ID. A Frame response must contain the exact
matching Frame:

```xml
<turbo-frame id="order-summary" src="/orders/42/summary">
  <OrderSummarySkeleton />
</turbo-frame>
```

Missing `loading` means eager. Use `loading="lazy"` only when the native host
has a concrete visibility signal:

```tsx
function LazyFrameBoundary() {
  const frame = useTurboLiteFrame()

  useEffect(() => {
    if (screenIsLikelyNext) void frame.preload()
  }, [frame.preload, screenIsLikelyNext])

  useEffect(() => {
    if (isVisible) void frame.load()
  }, [frame.load, isVisible])

  return <FramePlaceholder state={frame.state} />
}
```

Connect `isVisible` to screen focus, intersection/layout observation, or list
viewability—not a timer. `preload()` fetches, parses, and validates but does not
render or navigate. `load()` reuses a valid prepared response. A new document
invalidates prepared Frames.

When a Frame, link, form, or Stream redraws the content around a Frame, that Frame
is new: it shows its placeholder and loads its `src` again. Call `load()` from the
component inside a lazy Frame, as above, because it mounts again with the new
placeholder. So put only a placeholder in a Frame with a `src`, not content that
must stay.

Do not record a preload as an impression. Record visibility after commit.

## Refresh

```tsx
function RefreshStatus() {
  const runtime = useTurboLiteRuntime()

  useEffect(() => {
    const timer = setInterval(
      () => void runtime.refresh({ frame: "status" }),
      60_000,
    )
    return () => clearInterval(timer)
  }, [runtime])

  return null
}
```

Without `frame`, the whole page loads again. A Frame loads the last URL that was
opened in it, else its `src`. A refresh waits for running form POSTs. It does not load
after one that fails or opens another page, so the errors stay visible. The next
refresh loads again.

A refresh mounts its content again and shows it as loading. For a timer, refresh a
small Frame, and keep inputs, maps, and scroll views outside of it.

## Streams

Turbo Lite supports same-response Stream actions targeting exact IDs:
`append`, `prepend`, `replace`, `update`, `remove`, `before`, `after`, and
`refresh`.

```xml
<turbo-stream action="replace" target="status">
  <template><Status id="status" tone="success">Saved</Status></template>
</turbo-stream>
<turbo-stream action="append" target="orders">
  <template><OrderRow id="order-42" /></template>
</turbo-stream>
```

Keep IDs unique and stable within the active tree. Missing targets are typed
diagnostics and no-ops. Siblings apply in source order; a later failure does not
roll back earlier committed sibling actions. `refresh` reloads the current
runtime in place without changing native history.

Action Cable, WebSockets, CSS selectors, morphing, permanent elements, and
custom actions are not implemented.

## Failure and fallback behavior

The last successful UI remains visible after network, media-type, parse, Frame,
or safety-limit errors. Provide host-owned pending and error affordances from
snapshot state and `onError`; do not assume a blank render means the runtime
will show an error screen.

Unknown wrapper elements keep rendering known children and emit
`UnknownElementError` once per revision. Unknown leaf elements render nothing.
Monitor these errors: otherwise server/native component drift can silently hide
controls or content.

Reject or fix responses with malformed XML, scripts, DTD/entity declarations,
processing instructions, duplicate active IDs, oversized payloads, excessive
depth, or unsupported media types. Do not loosen limits globally to accept one
bad response.

## Default limits

| Resource | Default |
| --- | ---: |
| UTF-8 response body | 1 MiB |
| Element depth | 64 |
| Nodes | 10,000 |
| Attributes per element | 64 |
| Total decoded text | 256 KiB |
| Streams per response | 100 |

Apps may lower limits through the Provider or runtime. Raising a limit requires
evidence about the largest valid response and device memory/latency impact.
