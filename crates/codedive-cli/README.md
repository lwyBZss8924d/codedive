# Sending an image in print mode

Run `codedive -p 'Read this diagram' @diagram.png` to attach a local image. The named model in your user `models.json` should declare its input types. For example, a provider can list a text model and a vision model.

```json
{
  "providers": {
    "local": {
      "api": "openai-completions",
      "baseUrl": "http://127.0.0.1:8080/v1",
      "models": [
        { "id": "writer", "input": ["text"] },
        { "id": "viewer", "input": ["text", "image"] }
      ]
    }
  }
}
```

To switch just the image turn, put the following in your user `settings.json`.

```json
{
  "defaultProvider": "local",
  "defaultModel": "writer",
  "imageModel": "local/viewer"
}
```

The file contents determine the image type. A valid PNG can have no extension. An image suffix such as `.png` requests validation even if the file is empty. Supported formats are PNG, JPEG, GIF and WebP. The client checks the container and dimensions without decoding pixels. An invalid image blocks the whole turn, including on `--continue`. Each image can contain at most 3,375,000 bytes and 36 million pixels. Each turn can contain at most 16 images and 18,000,000 base64 bytes in total.

When choosing a model explicitly, supply its ID immediately after `--model`. For example, use `--model viewer --no-session`. The option parser consumes the next word as the value even when it looks like a flag, so `--model --no-session` selects a model named `--no-session` and leaves session saving enabled.

A vision-capable active model takes precedence. The catalog accepts `inputModalities`, `supportsImages` and `supports_images` as alternatives to `input`. If you supply several, their image capabilities must agree. A named model without a declared image capability needs an image override. If the override is absent, ambiguous or text-only, the command stops before opening the journal or contacting a provider. A unique bare model ID is also accepted. With an explicit `--base-url`, the caller selects a direct endpoint without a capability catalog. Ensure it accepts images.

An override can send your current conversation and attachment to a different provider. Choose the destination in **user settings**. Project settings cannot redirect the attachment. The destination uses its own endpoint and credentials. A later `codedive -p --continue 'What did we learn?'` returns to the normal model.

To refuse new images and hide stored image blocks on the wire, set `{"images":{"blockImages":true}}` in the user or project settings. The project path is `.codedive/settings.json`, with `.pi/settings.json` used only if the primary file is absent. A project cannot undo a user block. The original image remains in the saved session. While images are blocked, automatic compaction estimates the space used by omission notices. A later permitted vision request can reuse images from retained turns without reopening the original file. Turns already replaced by a summary stay outside the active context. Use `--no-session` to avoid saving the conversation. These controls apply to typed image blocks. They cannot identify arbitrary encoded media embedded in plain text or tool output.

## Check routing

In an isolated Linux guest with loopback only, run `bun crates/codedive-cli/probe/image-switch.ts /absolute/path/to/codedive` to switch between text and vision models in a resumed chat. The probe checks the actual requests and confirms the saved image remains unchanged.

Run `bun crates/codedive-cli/probe/image-admission.ts /absolute/path/to/codedive` to check byte and count limits, invalid files and unchanged journals on refusal. Run `bun crates/codedive-cli/probe/images.ts /absolute/path/to/codedive` in a disposable Linux environment with loopback networking. The probe uses synthetic keys, checks exact PNG bytes, rejects unsafe routing before a POST and verifies image replay after removing the original file. Run `bun crates/codedive-cli/probe/images-responses.ts /absolute/path/to/codedive` to check token accounting, a temporary project block near the compaction threshold, image restoration and a return to the default text model. For a build with transient request retries, append `--retry` to the second probe to exercise a 429 on the image route.
