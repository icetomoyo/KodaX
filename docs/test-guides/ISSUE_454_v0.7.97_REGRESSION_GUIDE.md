# Issue 454: inline base64 images in Script call records

Fixed after `v0.7.97-rc.5`, unreleased. A unit test sends a data URL through
a host tool. Run these steps against a real Host before release.

## Contract

- A `kodax.script` record of type `call.started`, `call.prepared` or
  `call.settled` holds no inline base64 data URL. In its place is
  `[omitted <media type>;base64: <bytes> bytes, sha256 <hex>]`, where the
  hash is of the decoded bytes.
- The tool still receives the whole data URL.
- A data URL inside longer text, and raw base64 without `data:`, are kept.

## Setup

- A KodaX build that contains the fix, used as both the Host and the SDK.
- KodaX Space connected to that Host.

## Cases

### 1. An image artifact from a script call

1. In KodaX Space, start a new session in AMA script mode and ask for a
   short PPT with several images, so the script calls
   `create_artifact({ kind: "image", content: "data:image/jpeg;base64,…" })`.
2. Expected: the artifacts are created and show the images.
3. Open the session file. Expected: no `kodax.script` record contains
   `;base64,` followed by image data, and each such call shows
   `[omitted image/jpeg;base64: … bytes, sha256 …]`.
4. Expected: the `kodax.script` records together are a few KB per image
   call, not several times the image size as in the report (32 images,
   5.89 MiB of records).

### 2. The hash matches the artifact

1. Take one `sha256` from a record in case 1 and the artifact file it
   created.
2. Run `certutil -hashfile <artifact> SHA256` (Windows) or
   `sha256sum <artifact>`.
3. Expected: the hashes match if the tool saved the decoded bytes
   unchanged. If Space converts the image before saving, they differ, and
   that is expected.

### 3. Resume and script_read

1. Restart the Host and reopen the session.
2. Expected: the session opens with its earlier messages and artifacts.
3. Ask the model to use `script_read` on one of the image calls.
   Expected: it returns the call with the placeholder, not an error.
