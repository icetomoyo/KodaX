<!-- @key script.description -->
Run an async JavaScript function body in an isolated QuickJS VM (no process/fs/network/import; reach everything via `await tools["NAME"](input)` or bare `NAME(input)`).
- Reading results: every call resolves to a Leaf. Use `r.text()` for clean raw text (strips retrieval headers and line numbers; use for HTML, prose, and plain-text write confirmations) or `r.json()` only for JSON responses (throws on `isError`; returns structured `data` when present). Check `r.isError` before dependent steps.
- Concurrency & context: use `Promise.all(...)` for independent readonly calls; mutations run in order. Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).
- Unknown multi-page formats: fetch once and save with `store(key, value)` (shared across cells in this Run, up to 128 entries / 1MiB; `store(key, undefined)` deletes; lost on host restart), return one short sample to inspect the layout, then `load(key)` in the next cell to parse, filter, and count in JS instead of dumping raw pages into context.
- Safety & bounds: partial effects remain on failure or cancellation — inspect `calls` before retrying and only run items that have not already succeeded. Large outputs (>1MiB) return `{ result_ref: { callId } }`; page with `await read_result(callId, offset)`. `text(v)` emits progress; `yield_control()` observes a running cell (`script_wait` until `cleanupComplete`). Foreground shell only; agent control tools and undo run natively.

<!-- @key script.description.intro -->
Run an async JavaScript function body in an isolated QuickJS VM (no process/fs/network/import; reach everything via `await tools["NAME"](input)` or bare `NAME(input)`).

<!-- @key script.description.reading -->
- Reading results: every call resolves to a Leaf. Use `r.text()` for clean raw text (strips retrieval headers and line numbers; use for HTML, prose, and plain-text write confirmations) or `r.json()` only for JSON responses (throws on `isError`; returns structured `data` when present). Check `r.isError` before dependent steps.

<!-- @key script.description.reading.typed -->
- Reading results: every call resolves to a typed `Leaf<T>`. Check `r.isError` first (use `r.text()` for error details), then call `r.json()` to read the structured fields and process them in JS (`r.json()` throws on `isError`).

<!-- @key script.description.reading.mixed -->
- Reading results: every call resolves to a Leaf. Check `r.isError` first (use `r.text()` for error details), then call `r.json()` for typed `Leaf<T>` / JSON responses (`r.json()` throws on `isError`) or `r.text()` for plain-text responses.

<!-- @key script.description.concurrency.parallel -->
- Concurrency & context: use `Promise.all(...)` for independent readonly calls; mutations run in order. Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).

<!-- @key script.description.concurrency.serial -->
- Execution & context: tools in this session run sequentially in call order; await dependent steps one at a time. Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).

<!-- @key script.description.concurrency.scoped -->
- Execution & context: tools sharing the same `serialScope` run sequentially in call order; independent scopes may run concurrently via `Promise.all(...)`. Explicitly `await` dependent steps. Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).

<!-- @key script.description.concurrency.mixed -->
- Concurrency & context: use `Promise.all(...)` for independent readonly calls and independent `serialScope`s; calls sharing a `serialScope` (and unscoped mutations) run sequentially in call order. Explicitly `await` dependent steps. Everything you `return` or emit with `text()` stays in conversation context; shape and filter leaf data in JS so you `return` only what the next step needs — full leaf outputs stay out of context (`script_read` inspects receipts later).

<!-- @key script.description.store.retrieval -->
- Unknown multi-page formats: fetch once and save with `store(key, value)` (shared across cells in this Run, up to 128 entries / 1MiB; `store(key, undefined)` deletes; lost on host restart), return one short sample to inspect the layout, then `load(key)` in the next cell to parse, filter, and count in JS instead of dumping raw pages into context.

<!-- @key script.description.store.compact -->
- Cell state: use `store(key, value)` and `load(key)` to share compact JSON across cells in this Run (up to 128 entries / 1MiB; `store(key, undefined)` deletes; lost on host restart).

<!-- @key script.description.safety.base -->
- Safety & bounds: partial effects remain on failure or cancellation — inspect `calls` before retrying and only run items that have not already succeeded. Large outputs (>1MiB) return `{ result_ref: { callId } }`; page with `await read_result(callId, offset)`. `text(v)` emits progress; `yield_control()` observes a running cell (`script_wait` until `cleanupComplete`).

<!-- @key script.mode-guidance.cells -->
Tools named in these instructions that are not listed natively (such as `read`, `edit`, `grep`, `web_fetch`, and Host tools) run inside `script_exec` via `await tools["NAME"](input)`. Inside a cell, read clean data with `r.text()` or `r.json()`, compute loops, filtering, and counts in JS, and return only the compact answer. When the format across many pages is unknown, fetch and `store()` them in one cell, return one short sample to inspect, then `load()` and parse/count in code instead of dumping all raw pages into context.

<!-- @key script.mode-guidance.cells.compact -->
Tools not listed natively run inside `script_exec` via `await tools["NAME"](input)`. Inside a cell, read results with `r.text()` or `r.json()`, run loops, branching, and filtering in JS, and return only the compact answer.
