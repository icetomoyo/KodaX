<!-- @key script.description -->
Run an async JavaScript function body in an isolated, fresh VM. Use await tools["NAME"](JSON arguments) with the input contracts below. A tool whose name is a free identifier can also be called bare as NAME(input); JavaScript built-ins and the helpers below keep their own meaning. Independent readonly calls may run concurrently; mutations retain call order. The VM itself has no process, filesystem, network or import access, so reach those through tools. store/load share at most 128 JSON entries and 1MiB within this Run; store(key,undefined) deletes. A host restart loses stored values. After a restart, do not rerun a call whose outcome is unknown, because its effect may already be applied. text(value) emits bounded output. yield_control() returns an observation while the cell keeps running; follow it with script_wait until cleanupComplete. Repeated yields merge into one observation. Optionally return a JSON summary; full leaf outputs persist in receipts. Leaves return {content,isError,metadata,data?,sourceContent?}, or {result_ref,isError,...} for large output. sourceContent, when present, is the tool's original content (string or blocks) before display formatting. Structured tools may provide data:{kind:"json",value} from their original JSON field. Text readers may provide data:{kind:"text",...}; data.text joins source lines with LF, excluding line labels and display notes; original line endings and terminal-newline presence are not preserved. data.lineCount counts window lines. data.complete means whole-file coverage; data.next holds continuation read arguments when present. Model receipts may omit displayed duplicate data.text/value with an original receipt reference; guest results and selected return values stay complete. If result_ref exists, page original JSON with await read_result(result.result_ref.callId,offset), following nextOffset. Check isError and original warnings/continuation evidence before dependent operations. Partial effects are retained on failure/cancellation; inspect receipts and never blindly replay a cell. Agent control tools and undo are not callable inside cells; call them natively. Existing permissions and shared work budget apply to every leaf. Foreground shell only.

<!-- @key script.value-reference-note -->
References identify identical return data in this response: value_from_receipt replaces value; value_fields_from_receipts supplies omitted value fields. Use receipt id and field; no additional tool call is needed.

<!-- @key script.mode-guidance.cells -->
File, search, repository and web tools that these instructions name but this request does not list natively, such as `read`, `edit` and `grep`, run inside `script_exec` as tools["NAME"](input). Use a cell when several calls feed each other or when only a summary of their output is worth keeping, because the cell keeps raw output out of the conversation.

<!-- @key script.mode-guidance.dispatch -->
Call a native tool directly when one call answers the question. Reach for `script_exec` when several calls feed each other, when you are filtering or aggregating their output, or when only a summary of that output is worth keeping, because the cell keeps raw output out of the conversation.

<!-- @key script.code-mode.callable-tools -->
Callable tools, with the same input contracts as the native tools of the same name:

<!-- @key script.code-mode.unlisted-tools -->
A tool outside this list is reachable natively through tool_search and tool_describe. A cell binds its callable tools when this request is built, so a tool activated later is callable natively but not inside a cell.

<!-- @key script.mode-guidance.bridge -->
`tool_call` reaches the same tools one call at a time. Use it for a single call whose full result you need.
