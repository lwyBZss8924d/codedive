# Image attachments

This crate builds image-bearing user turns for the common message format.
The embedding application owns the provider connection, clipboard access,
model catalog, settings trust decisions and session file.

## Attach and send

```rust
let workspace = Workspace::new(project_dir)?;
let turn = workspace.prompt("Describe @shot.png")?;
let (reference, block_images) = image_settings(user_settings, project_settings)?;
let router = Router {
    active: selected,
    available: models,
    image_model: reference.as_deref(),
    block_images,
};
let mut session = Session::resume(saved_jsonl)?;
let reply = session.send(&router, &turn, stamp, |model, messages| {
    provider.send(model, messages)
})?;
session.save(&mut output)?;
```

- `Workspace::prompt` keeps the text and finds image paths in order. Quote
  paths with spaces as `@"screen capture.png"` or escape the spaces.
  The workspace supplies the base for relative paths. Absolute paths,
  `~/`, parent paths and symlinks may name regular files outside it.
  Directories are skipped in prompts. Devices, pipes and Git metadata are
  refused. A 12-byte prefix identifies supported formats regardless of name.
  Text such as `@notes.png` stays available for the text file expander.
  Explicit image requests still require a valid image.
- Register `Turn::attach_image` as the cell or direct `attach_image` handler.
  It accepts a JSON path string, a data URI string, `{"path":"shot.png"}`,
  `{"dataUri":"data:image/png;base64,…"}` or Base64 in `data` with an optional
  `mimeType`. A native host with bytes calls `turn.attach(Image::from_bytes(bytes)?)`.
- For paste, pass `clipboard_image(platform, source)?` to `turn.attach`.
  Implement `Clipboard::read` with a trusted argv runner or native adapter.
  Wayland uses `wl-paste`, X11 uses `xclip` and macOS uses `pngpaste -` or a
  host pasteboard reader returning PNG bytes. The host must bound stdout
  and enforce the supplied deadlines. No command comes from prompt text.

The validator checks signatures, dimensions and container framing, including
PNG chunk CRCs, JPEG scan lengths and table selectors, GIF sub-blocks
and VP8 keyframe tags. JPEG and GIF metadata after the end marker is retained. It does not decompress pixels. The default limits are 36 million
pixels and 3,375,000 bytes per image (4,500,000 padded Base64 characters).
A turn holds up to 16 images and 18,000,000 encoded characters. Oversized
inputs fail without resizing or re-encoding the image.

## Routing and persistence

`Model::from_metadata` reads input modalities or an explicit image flag.
Use `Model::for_profile` when the provider also has `modelOverrides`.
It looks up the exact listed ID. An explicit `input` array replaces the
listed modalities. A missing or null `input` inherits them unless the
override supplies an image flag. Conflicting declarations in one layer
reject an attachment. An image flag alone cannot lift a canonical text
restriction. These rules also apply when switching models and replaying
saved images. Text requests can use a vision model without configuring a
valid fallback. User and project blocks still apply.

The host supplies credential availability separately. For fresh attachments
the active vision model wins. Otherwise `imageModel` must resolve to one
configured vision model using a qualified provider/model ID or a unique
bare ID. An unusable configured reference reports `ImageModelUnusable`
with the reference and reason. A refusal leaves the session and provider untouched.
A user or project `images.blockImages` setting blocks fresh attachments before
routing and substitutes text for historical images on subsequent requests.

`Stamp` carries an entry ID, ISO timestamp and Unix milliseconds. A permitted
send appends the user row before invoking the provider. Use `append_row`
for external assistant and tool result rows. Save writes a full JSONL
snapshot to a fresh destination. Resume validates embedded images and follows
the latest row's parent chain. Each image block has `type`, `data` and
`mimeType`. Replay needs no original files.

An override lasts one turn. A subsequent text-only model receives text
placeholders for old images. The stored rows retain their data, so the next
vision-capable request can use all images on that branch.

## Verification

Run `bazel build //crates/codedive-images:codedive_images` and
`bazel test //crates/codedive-images:images_test` with the pinned toolchain.
The AnTT contract in `policy` proves the dispatch predicate over four
Boolean inputs, including refusal when images are blocked or neither route
can serve them. Tests exercise the metadata used to compute these inputs,
byte-level validation, clipboard adapters and save/resume behavior.
