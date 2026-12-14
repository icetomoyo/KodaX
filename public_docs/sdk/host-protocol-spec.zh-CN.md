# 实现 KodaX Host 协议 v2 客户端

本文适用于 `kodax/2` 修订版 8。选择接入方式见 [SDK 概览](overview.zh-CN.md)，
TypeScript 用法见 [Host 客户端指南](host-client.zh-CN.md)，各方法的参数与结果见
[自动生成的方法参考](host-protocol-reference.md)。

## 固定版本并运行一致性测试

从同一 npm 版本或同一 [GitHub Release 标签](https://github.com/icetomoyo/KodaX/releases)
获取两份文件。用各自的 `.sha256` 或发布页的 `SHA256SUMS` 校验下载内容。

| npm 导出 | Release 文件 |
|---|---|
| `@kodax-ai/kodax/protocol/contract.json` | `kodax-host-protocol-v2-rev8.contract.json` |
| `@kodax-ai/kodax/protocol/conformance.json` | `kodax-host-protocol-v2-rev8.conformance.json` |

契约按用途组织 JSON Schema 2020-12 片段。`contractFormat` 表示文件结构版本，
与线协议修订号独立。确认两份文件的 `protocol` 和 `revision` 相同。
独立运行夹具中四组数组的每一项，将结果与 `expected` 比较。

- `codec` 提供原始帧字符串，包括损坏的 JSON。比较信封类型以及样例列出的
  id、错误码或解码后的错误字段。
- `viewSync` 用 `current` 和 `patch` 测位置判断，或用 `view` 和 `ops` 测原子更新。
  使用通用视图，保留原对象，比较包含未知键在内的完整结果。
- `closeCodes` 给出每个数字关闭码对应的动作和客户端错误。
- `wireSamples` 提供已解码的帧。先检查信封，再按方法名或成功帧的 `responseTo`
  选择 Schema。严格校验请求参数，宽容读取 Host 输出。`reject` 表示结构校验失败。
  `host_tool_blocks_unsupported` 表示结构正确，但协商修订版不支持内容块。
  样例指定 `revision` 时以它为准。`accept` 只涉及结构和这项版本检查，
  不依赖实际会话、blob 存储、凭据或授权。

## 连接与协商

每帧发送一个 UTF-8 编码的 JSON-RPC 2.0 对象。先发 `initialize`，等成功后再调用。
遵守握手上限 `preInitializeFrameChars` 和 `initializeTimeoutMs`。报出支持的最高
修订号，双方采用较低值。每次连接以返回的 `methods`、`locks` 和 `limits` 为准。
按角色可用平面检查 `restricted` 标记的参数路径。探测连接和启动检查连接仅可用
`access.probeMethods`。

- WebSocket 路径为 `/v2`。使用 HTTP 回退时，向 `/v2/events` 发送空 POST，
  读取 SSE `open` 事件的 `stream`。向 `/v2/messages` 按顺序逐次 POST，
  正文为流名称、LF 和一帧或多帧，帧之间用 LF 分隔。`message` 事件带帧，
  `close` 事件带关闭码。
- stdio 每帧一行，以 LF 结尾，省略 `auth`。从 stdout 读帧，同时单独读取 stderr。
  stdout 的 EOF 表示连接结束，没有关闭码。超长行会断开连接。
- `kodax host connect --stdio` 查找或启动共享 Host，并处理 IPC 认证。
  关闭 stdin 仅断开本客户端。桥接进程转发 `host.draining`，不会重连或重放调用。
- `kodax host serve --stdio --home <dir>` 启动独占 `<dir>/.kodax` 的私有 Host。
  关闭 stdin 启动停机流程。退出码见 [stdio 绑定](host-protocol-reference.md#the-stdio-binding)。

重连时复用 `instanceId` 和 `instanceSecret`。并发客户端应各用一对，
复用同一对会替换旧连接。在 `expiresAt` 前用 `auth.renew` 以相同主体和角色续期。
若返回 `limits.idleTimeoutMs`，空闲时应发 `ping`。SDK 每隔超时值的三分之一
检查一次，若这段时间没有发帧就发 `ping`。

## 解码与重发

每个待答请求使用独立的非空字符串或安全整数 `id`，回复保留其类型。通知省略
`id`，不应答。只有失败帧可带 `id: null`。JSON 解析失败返回 `-32700`，
批量数组和位置参数返回 `-32600`。成功帧的结果是对象。

方法入参只发声明的字段。Host 拒绝严格输入对象中的未知字段。输出 Schema
描述当前 Host 发送的内容。客户端**必须容忍所有层级的新增字段**，包括
`result`、`localResult`、错误数据和服务端通知的 `params` 或 `localParams`，
即使 Schema 标明 `additionalProperties: false`。继续检查已知字段的类型。
本地平面在存在本地变体时使用该变体。

按 `error.data.kodaxCode` 分支。把未知码视为 `internal`，`retryable` 取
`false`，原因为 `unknown_error_code:<code>`。用 `reason` 和 `incidentId`
辅助诊断。重试时遵守 `retryAfterMs`。

同一命令意图跨连接使用相同的 `requestId`。新意图换新值。`request.cancel`
引用待答请求的 RPC `id`。断线后可以重查。对 `resend: auto` 命令，
按原参数和原 `requestId` 重发，回复可能反映当前状态。同一 id 用于不同意图
可能返回 `conflict`。若 `noResendCommands` 中的命令可能已到达，应报告
`unknown_outcome` 并读取状态核对。发出 `endsClientCommands` 中的命令后，
若连接丢失则结束客户端，若明确被拒则仍可使用。

收到 `host.draining` 后不再启动工作，继续读到断线。网络关闭时依
`closeCodes` 中的 `action` 处理。`stop` 结束恢复，`reconnect` 重连
（4401 先更新凭据），`back_off` 先等待再尝试。未知码如 1006 按
`reconnect` 和可重试的 `unavailable` 处理。每次重连重新握手。

## 同步视图

先选新的 `subscriptionId` 再发 `view.subscribe`。快照到达前缓存匹配的
`view.patch`。安装快照及其 `epoch` 和 `seq`，按到达顺序重放缓存。
忽略过期连接和旧订阅的消息。`view.reset` 替换快照和位置，
`view.closed` 结束订阅。

只接受同一 epoch 且序号恰好为 `seq + 1` 的补丁。在副本上依次执行，
全部成功才一起提交视图与位置。

- `item.put` 先移除同 id 的旧项，再将完整新项插入 `before` 指定的项之前。
  省略锚点就放到末尾。要原位更新非末项，应指定原来的下一项。
- `item.remove` 删除指定项。
- `item.append` 只可追加到 `text`。原本有 `textTotal` 时才加上追加长度。
- `set` 替换顶层键。缺少 `value` 表示删键。显式 `null` 表示置空。
  保留不认识的键和条目字段。

目标或锚点不存在返回 `missing_item`。未知操作、追加到其他字段或
用 `set` 修改 `items` 返回 `unknown_op`。任一操作失败、序号断层、
重复或 epoch 切换时，丢弃整个补丁，保持原副本不变，重新订阅获取快照。
尽可能取消旧订阅。断线重连后也应重新订阅。

文本长度与偏移以 **UTF-16 代码单元**计。`A` 和 `好` 各占一个，`😀` 占两个。
`ViewItem.textTotal` 存在时表示全文长度，`text` 是后缀，其起点为总长减后缀长度。
`ToolCall.inputTotal` 存在时表示完整输入长度，`inputText` 是前缀。
遵守 `viewSync` 的窗口上限，避免截断代理对。窗口移动时应接受整项替换。

## 恢复租约和上传 blob

重连后持有方逐个调用 `lease.resume`。没有实例密钥时租约随连接结束。
收到 `not_found` 时重新注册，包括 Host 重启的情况。等待中的工具调用可在恢复后送达。
已送达而失联的调用可能进入 `unknown`。先用 `lease.call.get` 查询并核对副作用，
再考虑发起新调用。`not_sent` 表示从未发出。

用 `callId` 关联 `lease.request` 和 `lease.complete`。工具已执行但失败时返回
`result.isError`。返回 `error` 表示结果未知。`lease.cancel` 尽力送达，
收到后停止匹配的工作并抑制迟到的完成通知。`already_settled` 表示调用已经结束。

修订版 7 的工具 `result.content` 使用字符串。修订版 8 还支持文本和图片块。
遵守内容块数、图片数和图片大小限制。每张图应使用在该调用所属会话中已提交的
`blobId`。显式 `mediaType` 须与上传类型一致。保留策略的 `evictAt` 若存在，
须大于等于 `keepLatest`。

1. 对原始字节计算 SHA-256，以小写十六进制摘要、媒体类型和字节数调用
   `blob.begin`。同一会话内相同字节去重。保留返回的 `blobId`，不要解析它。
2. 从 `received` 指示的**字节**偏移续写。`blob.write` 发送 base64 块，
   解码后不超过 `blobChunkBytes`。按回复的 `received` 前进。丢失回复时可原样重发，
   不可跳过字节。
3. `received` 等于 `byteLength` 时调用 `blob.commit`，即使 begin 后立刻满足也要提交。
   哈希不匹配时丢弃上传内容。
4. 用 `blob.read` 读取，跟随 `nextCursor` 直到它消失。校验整体长度和摘要。
   遇到 `resync_required` 从头读取。
