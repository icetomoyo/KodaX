# 在 KodaX Host 上运行平台后端

这篇指南写给平台团队：你们的后端为自己的用户使用 KodaX Host。后端以 `service` 角色连接；如果它运行在 Host 所在的机器上，则以 owner 身份连接。它给 Session 设上限、出借 key 和工具、启动子 Agent。一个 Host 只属于一个人。由你的平台决定这个人是谁、他用哪个 Host。Host 内部不做租户隔离。

- 连接、核心循环和错误：[编写客户端](host-client.zh-CN.md)。
- 每个方法的参数和结果：[Host 协议参考](host-protocol-reference.md)。
- `host.json`、token、角色和 `userLocks`：[运行 KodaX Host](../deployment/host.zh-CN.md)。
- 把 KodaX 嵌入你自己的进程：[进程内](in-process.zh-CN.md)。

## 谁能调用什么

Host 把方法分成几个平面，每个角色能到达其中一部分。数据平面包括 Session、Run、历史、子 Agent 和记忆。设置平面包括这个人的配置、provider、MCP server 和扩展。受信平面包括租约、`session.policy.update`、`session.promote` 和下面列出的受信参数。本地平面管理 Host 本身和它所在机器上的路径。

| 角色 | 怎么连接 | 能到达 |
|---|---|---|
| `owner` | 本机的令牌文件，`ensureKodaXHostClient` 就是这样连的 | 数据、设置、受信、本地 |
| `user` | `sub` 等于 Host 的 `server.owner` 的 JWT，或者配对过的设备 | 数据、设置 |
| `service` | `sub` 在 `server.services` 名单里的 JWT | 数据、受信 |

`service` 不能调用 `interaction.respond`，因为审批和提问是问这个人的。`user` 不能调用 `agent.registration.*`，因为外部 Agent 注册只留给 owner。

只有能到达受信平面的角色才能发送这些参数：

- `session.create` 的 `policy`。
- `input.submit` 的 `budget`、`prompt` 和 `leases`。
- `run.startTool`、`run.recover`、`command.execute`、`review.start`、`agent.reviewLean`、`actor.spawn`、`actor.followup`、`workflow.start`、`session.compact` 和 `provider.reasoning.probe` 的 `leases`。
- `workflow.start` 的 `script`。脚本运行时没有沙箱。

网络角色用 `project` 指定项目，它是工作区里的一个路径。`projectRoot`、`localAttachments` 和 `session.create` 的 `mcpServers` 只给 owner 用。

调用连接没有的方法，报 `method_not_found`，和调用 Host 没有的方法得到的回答一样。发送角色不能发的参数，报 `forbidden`，reason 为 `param_not_allowed`。根据握手结果的 `methods` 决定做什么，不要根据 `role`。

## 用 Session 策略设上限

策略约束一个 Session 的每个 Run，不管是谁提交的。在 `session.create` 上设置：

```ts
const { session } = await host.call('session.create', {
  requestId: createRequestId(),
  project: 'app',
  policy: {
    tools: ['read', 'grep', 'glob', 'lookup_order'],
    budget: { maxIter: 40, maxDurationMs: 10 * 60_000 },
    interactions: 'reject',
  },
});
```

| 字段 | 固定什么 |
|---|---|
| `tools` | Run 能用的全部工具，按名字列出。不设时沿用 Host 自己的上限。 |
| `budget` | `maxIter`（最多模型轮次）、`maxProviderAttempts`（rev 13，单次逻辑生成的物理请求上限）、`maxDurationMs`、`maxTokens`（含子 Agent 累计 Token 上限）和 `wrapUpOnLastIter`。 |
| `allowPrivateNetwork` | 默认 `true`（兼容本机与内网访问）。设 `false` 时 `web_fetch` 从首跳即阻断私网/回环目标（单调收紧，子 Run 和子 Agent 不可放宽）。 |
| `agentProfile` | 模型是谁：`id`、`name`、`version`、`surface`、`instructions`。 |
| `prompt` | 每个 Run 开始时带的规则和参考资料。见下一节。 |
| `interactions` | `wait` 把提问和审批交给人。`reject` 立刻回绝。 |
| `leases` | 这个 Session 每个 Run 都用的租约。见 [Run 用哪把 key](#run-用哪把-key)。 |
| `defaultSkill` | `{ name }`：每条输入都经过的 Skill，输入文字作为它的参数。 |

上限是一层套一层的。Host 的 `server.tools` 对每个 Run 都生效。Session 策略在它之内收窄，Run 又在 Session 之内收窄。两层设了同一项上限时，取较低的那个。Session 和 Run 发什么都放宽不了 `server.tools`。

自己的 Host（`createKodaXHost`、`spawnKodaXHostClient` 或 `kodax host serve --stdio`）不读 `server.tools`，那里只有 Session 策略这一层上限。

**去掉 KodaX 的工具。** `tools` 列的是留下的工具，所以要从 Session 已有的工具算出来：对一个策略里没有 `tools` 的 Session 调 `tool.list`，去掉不要的名字，把其余的用 `session.policy.update` 发出去。子 Agent 受同样的限制。Host 不认识的名字什么也不匹配，也不报错，所以要拿 `tool.list` 核对名字。模型通过 `mcp_search`、`mcp_describe` 和 `mcp_call` 使用 MCP 工具；要保留 MCP，就保留这三个。

你的应用自己有下面某项时，去掉 KodaX 对应的工具：

| 你的应用自己有 | KodaX 工具 |
|---|---|
| Agent 和任务委派 | `spawn_agent`、`send_message`、`followup_task`、`wait_agent`、`list_agents`、`interrupt_agent`、`agent_output`、`list_dispatchable_agents`、`run_workflow` |
| 定时任务 | `schedule`、`schedules` |
| Session 之间的消息 | `list_sessions`、`send_session_message` |
| 记忆 | `memory` |

在工具策略中排除 `memory`，即可关闭本 Session 的宿主记忆。模型不会看到索引，Run 结束后也不会写入笔记。

- `maxDurationMs` 从 Run 开始工作时算起，等人回答的时间也算在内。到时的 Run 以 `interrupted` 结束，code 为 `time_limit`。
- `maxTokens`（revision 7）限制本 Run 及其派生子 Agent 累计消耗的 `inputTokens + outputTokens`。Session 策略和 `input.submit.budget` 同时设置时取较小值。模型轮次结算后达到上限即不再派发后续工具或轮次，Run 以 `interrupted` 结束，`code` 为 `token_limit`。
- `wrapUpOnLastIter`（revision 7，默认 `false`）：配合 `maxIter: N`（`N >= 2`）使用时，Run 最多执行 `N - 1` 轮工具调用加 1 轮最终总结。此前至少执行过一轮工具的 Run 到达 `maxIter` 最后一轮时，Host 保留工具定义以复用 Prompt Cache，同时下发 `toolChoice: 'none'` 并提示模型立即输出最终总结（覆盖 `direct` 与 `script` 模式，严格不超出 `maxIter`）；Run 以 `completed`、`code: 'iteration_limit_wrapped_up'` 结算并带回完整 `finalText`（此时省略 `limitReached`）。`maxIter: 1` 不会禁用首轮工具；Session 策略设为 `true` 后，子 Run 不可关回 `false`。
- 未启用收尾而用完全部轮次的 Run，结局里有 `limitReached: true`。
- `allowPrivateNetwork`（revision 7，默认 `true`）：内置 `web_fetch` 始终拒绝云元数据地址、公网到私网的重定向，以及带凭据的 URL（`username:password@`，含初始请求与每一跳重定向）。省略或 `true` 保留默认的 `localhost` 与内网访问；设为 `false` 后，整个 Run 及其子 Agent 从首跳起即阻断直连回环、私网、链路本地与 CGNAT 地址（含连接时 DNS 校验），同时不误杀经本机 HTTP 代理（`NODE_USE_ENV_PROXY=1`）访问的公网域名。
- `service` 创建 Session 时不设 `interactions`，就是 `reject`。人创建的是 `wait`。
- `session.policy.get` 读取策略。`session.policy.update` 整个替换策略，对之后开始的 Run 生效；已经在工作的 Run 保持开始时的策略。
- 设了 `defaultSkill` 时，点名另一个 Skill 的输入（`/summarize the memo`）改走那个 Skill。Skill 在 Run 开始时才查找，所以排队中的输入用的是那时 Session 的设置。项目里没有这个名字的 Skill，输入报 `not_found`，reason 为 `default_skill_unavailable`。不基于 Skill 构建的 Agent，不设这个字段即可。

`session.create` 的 `agent` 指定 `agent.list` 里的一个 Agent。它的指令和工具被复制进策略，在 `policy` 设定的范围内再收窄，Session 也从这个 Agent 的模型开始。`agent` 和 `policy.agentProfile` 一起发，报 `invalid_params`。名字不存在，报 `not_found`。

`input.submit` 的 `budget` 再收窄单个 Run。带 `budget` 或 `prompt` 的输入单独开始一个 Run：不和其他等待中的输入合并，也不能 `steer`。

## 定制提示词

`prompt` 把你的规则和参考资料加进模型读到的内容。可以作为 Session 的 `policy.prompt` 设置，也可以作为单个输入的 `prompt` 设置，或者两者都设。

```ts
prompt: {
  context: [
    { key: 'house-style', kind: 'rule', text: 'Answer in British English.' },
    { key: 'order-faq', kind: 'reference', text: faqText },
  ],
},
```

- `rule` 是要遵守的。`reference` 是可以引用的资料。规则带着你的权威，所以来自用户的文本要放进 `reference`。
- `key` 由小写字母、数字、`.`、`_` 和 `-` 组成，最多 64 个字符。
- 最多 64 条。所有文本加起来不超过 32,000 个字符。
- 模型先读 Session 的条目，再读 Run 的。Run 的条目不能重用 Session 的 key。
- Run 的条目只对这个 Run 有效。下一个 Run 会告诉模型它们已经不可用。
- `kodaxGuidance: 'omit'` 去掉 Host 自己的工作指引。
- **`prompt.ephemeral`**（仅限单个 Run；`kodax/2` revision 10 支持纯文本，revision 12 支持图片）：为单次 `input.submit` 附带不可信的起始环境快照（`{ key, text?, images? }[]`，最多 16 条、文本总计 ≤ 16,000 字符、图片 ≤ 8 张且须通过 `blob.begin({ ephemeral: true })` 上传）：
  - 纯文本与带图条目统一采用 **Run 起始投射**，随本 Run 开场用户消息一起发送，并以确定性结构围栏和同组共享一次的信任声明包裹（保持在后续工具结果之前，不发生时序倒置；ACP CLI 桥接保留 `ephemeralSuffix` 回退）。
  - 绝不持久化到 canonical history、`history.read`、压缩摘要、`session.fork` 或 `session.rewind`；`run.recover` 恢复检查点会显式剥离以避免重放过期快照；与子 Agent 和 Workflow 严格隔离。
  - 禁止设置在 `SessionPolicy.prompt` 上：向 `session.create` 或 `session.policy.update` 传入 `policy.prompt.ephemeral` 在 TypeScript 类型与运行时均会被拒绝（`invalid_params`）。

## 出借凭证

凭证租约让 Run 用你的 key，而不是 Host 的。Run 需要 key 时，Host 向你的连接要，所以 key 从不存在 Host 上。

```ts
await host.call('lease.register', {
  requestId: 'acme-keys', kind: 'credential', providers: ['anthropic'],
});
host.answerLeaseRequests(async (request) => vault.keyFor(request.provider));
```

然后在 `input.submit` 上发送 `leases: { credential: 'acme-keys' }`，或者把租约绑到 Session 策略里。

- 租约 id 就是 `lease.register` 的 `requestId`。重发时回答同一个租约。同一个 id 下内容不同，报 `conflict`。
- `providers` 列出 1 到 64 个 provider。`expiresAt`（UTC 毫秒）是租约结束的时间。不设时，租约一直有效，直到 `lease.revoke`。
- 请求里有 `provider`、`sessionId`、`target`（Run、子 Agent 的一轮、workflow 或一次操作）和 `purpose`。用它们挑选 key、记到正确的账上。
- 没有 key 时返回 `undefined`，这次模型调用就会失败。不设处理函数时，每个请求都立刻被拒绝。
- 处理函数抛出的错误交给 `onError`。Host 只收到一个固定的词，所以错误信息里的 key 不会离开你的进程。

### Run 用哪把 key

1. 如果 Session 策略绑定了凭证租约，这个 Session 的每个 Run 都用它。客户端在这里启动的每一轮子 Agent 也用它。
2. 否则 Run 用启动它的那次调用里发送的租约。
3. 否则用 Host 自己的 key：先看 Host 的环境变量，再看用 `provider.key.set` 存下的 key。

在策略绑定了租约的 Session 里，调用自带租约会报 `invalid_params`，reason 为 `lease_bound_by_session`。

把租约绑到 Session，就把这个 Session 和你的客户端实例绑在一起：

- 你的连接需要 `instanceSecret`。没有时，Host 拒绝并报 `invalid_params`，reason 为 `instance_identity_required`。
- 你的实例必须持有这个租约。否则 Host 拒绝并报 `not_found`，reason 为 `lease_not_found`。
- 你的实例不在线时，需要这把 key 的 Run 在提交时被拒绝，报 `unavailable`，reason 为 `lease_holder_away`。

## 出借工具

`host_tool` 租约出借在你的后端里运行的工具。模型像调用自己的工具一样调用它们。

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{
    name: 'lookup_order',
    description: 'Finds an order by its id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    sideEffect: 'none',
  }],
});
host.answerToolCalls(async (call, { signal }) => ({
  content: await orders.describe(call.input.id, { signal }),
}));
```

然后在 `input.submit` 上发送 `leases: { hostTools: 'acme-tools' }`，或者把租约绑到 Session 策略里。

- 一个租约出借 1 到 64 个工具。名字以字母开头，由字母、数字、`_`、`.` 和 `-` 组成，不能和 Host 已有的工具重名。
- `sideEffect` 是 `none`、`idempotent` 或 `non_idempotent`。`none` 的工具只读，模型在规划时也能调用。其他工具在计划模式下不运行。
- `scriptCallable`（可选布尔值，出借工具默认 `true`）控制该工具是否允许在 `script_exec` 单元格内调用；面向界面控制或仅宜顶层直调的工具可设为 `false`。
- `timeoutMs`（revision 7，可选整数，`1_000`–`3_600_000` 毫秒）为单个工具覆盖 Host 默认反向调用超时（`KODAX_REVERSE_CALL_TIMEOUT_MS`，默认 60 秒），让长耗时业务工具可超过 60 秒运行而不拉高全局超时。`timeoutMs` 参与 `lease.register` 幂等校验：复用同一 `requestId` 但修改 `timeoutMs` 会报 `conflict`。
- **取消通知（`lease.cancel` 与 `AbortSignal`，revision 7）**：当 Host 因父 Run 停止（`run_stopped`）、单工具超时（`timeout`）或租约撤销（`lease_revoked`）不再等待在途 `host_tool` 调用时，会尽力发送单向通知 `lease.cancel { callId, leaseId, reason }`。`KodaXHostClient` 会中止 `answerToolCalls((call, { signal }) => ...)` 第二参数传入的 `signal`（断连或客户端关闭时同样中止），并在中止后抑制晚到的 `lease.complete`。既有单参回调（`answerToolCalls((call) => ...)`）保持完全兼容。
- `content` 是模型读到的内容。可选的 `structuredContent` 的结构在 `outputSchema` 里描述。处理函数还可返回 `endRun: { reason? }`（当前工具批次结算后正常结束 Run，不再采样模型）或 `handoff: { reason, instructions?, category?, target? }`（挂起 Run 等待人工接管）。
- JSON 结果默认上限为 1 MiB（`KODAX_HOST_TOOL_MAX_RESULT_BYTES`）。已上传的图片字节不计入该上限，协议帧大小限制仍然适用。
- 回答为错误的调用，在模型看来是结果未知的调用。处理函数抛出的错误交给 `onError`。Host 只收到 `host_tool_unavailable` 或 `host_tool_failed`。

不点名就不提供：

- 只有输入或 Session 指定了租约，Run 才拿得到租约里的工具。
- 工具上限按名字算，对出借的工具同样生效。如果设了 `server.tools` 或 `policy.tools`，要把你的工具名加进去。
- 上限之外的工具不会提供给模型。对它调用 `run.startTool`，Run 会以 "Tool is not active" 失败。
- 在 `reject` 的 Session 里，需要审批的工具调用不会运行。模型会被告知没有人可以问。

进程内的库没有审批回调时，会拒绝改变状态的工具。详见[进程内](in-process.zh-CN.md)。

### 出借工具返回图片

所有协议版本都支持字符串 `content`。当 `host.handshake.revision >= 8` 时，还可以按顺序返回 1–32 个图文块，其中最多 8 张图片。每张图片限 PNG、JPEG、WebP 或 GIF，最大 10 MiB。可选的 `mediaType` 必须与上传时声明的类型一致。

下面以渲染预览为例。`uploadPng` 按[分块上传示例](host-client.zh-CN.md#图片和附件)执行到 `blob.commit`，返回 `blob.blobId`。上传时使用本次调用的 Session，并把 `{ signal }` 作为每次 `host.call` 的第三个参数，以便响应取消。

```ts
host.answerToolCalls(async (call, { signal }) => {
  const { text, png, width, height } = await renderer.preview(call.input, { signal });
  const structuredContent = { width, height };
  if (host.handshake.revision < 8) return { content: text, structuredContent };
  const blobId = await uploadPng(call.sessionId, png, signal);
  return {
    content: [
      { type: 'text', text },
      { type: 'image', blobId, retention: { slot: 'viewport', keepLatest: 2, evictAt: 2 } },
    ],
    structuredContent,
  };
});
```

直接使用协议时，把上述返回值放入 `lease.complete` 的 `result`，沿用原来的 `callId`。图片只接受当前 Session 已提交的上传 ID（`b_…`）。本地路径、内联字节和视图附件 ID（`a_…`）均无效。等待 `run.wait` 时保持读取通知、处理响应，收到匹配的 `lease.cancel` 就停止上传。

即使省略 `retention`，Host 也会把通过校验的图片保存到 Session 的 `.media`。损坏的图片会替换为不可用提示，脚本仍能读取其余块和 `structuredContent`。读取视图附件时，用该附件自己的 ID 调用 `blob.read`。

设置 `retention` 后，同一 `slot` 的图片数超过 `evictAt`（1–128）时，Host 只保留最近 `keepLatest`（1–64）张图片，把较早的帧折叠成文字。阈值默认为 `max(2 * keepLatest, keepLatest + 2)`，不能小于 `keepLatest`。如上例所示，两者相等即为严格滑窗。`slot` 和可选的 `label` 均不得为空白，最长 128 个字符。折叠只影响模型请求，模型可用占位文字中的 `observationId` 调用 `visual_inspect` 回看。

### 告诉 Auto 审查者调用作用于什么

Auto 模式下，由一个审查模型决定工具调用能否运行。会改变状态的工具交给这个审查者。
审查者看到工具名和输入。像 `{ jobId: 'j-81' }` 这样的输入，说明不了这个任务部署到预发环境还是生产环境。

给这样的工具设置 `reviewFacts: true`，并回答审查请求：

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{ name: 'deploy', description: 'Runs a deploy job.', sideEffect: 'non_idempotent',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    reviewFacts: true }],
});
host.answerToolReviews(async (request) => {
  const job = await jobs.get(String(request.input.jobId));
  return job ? `job ${job.id} deploys to ${job.environment} / ${job.service}` : undefined;
});
```

- Host 只在审查者判定一次调用之前询问，而且只问设置了 `reviewFacts` 的工具。
- 用一两句平实的话说明真实目标，最多 1024 个字符，超出部分会被截掉。没有可补充的就返回 `undefined`。
- 审查者把你的文字和输入一起阅读。你的文字补充事实，不替代输入。
- Host 最多等 3 秒。你不在线、超时或处理函数抛错时，审查照常进行，不带你的文字，和没有设置 `reviewFacts` 时完全一样。
- 环境里的文字（例如按钮标签）只当作数据引用。审查者把你的文字当作数据而不是指令，标签里替放行说话的文字左右不了它。
- 审查者的内置策略只对凭据访问、修改 KodaX 权限设置和系统破坏发问。要让生产部署这类业务风险被询问，把它写进用户策略（`autoReview.policy`）或管理员策略。你的文字让这条规则能作用到输入只有一个 id 的调用上。
- `sideEffect` 为 `idempotent` 或 `non_idempotent` 的工具，按会话之外的改动来审查。

### 延迟加载低频出借工具与调用关联

后端出借大量业务工具时，给低频工具设置 `deferLoading: true`，避免它们的完整 schema
每轮都占请求：

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{
    name: 'export_audit_csv',
    description: 'Exports an audit log to CSV. Accepts date range and column filters.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    sideEffect: 'none',
    deferLoading: true,
  }],
});
host.answerToolCalls(async (call) => {
  // 把执行请求与 tool:before / tool:after 和 permission.toolCallId 对应起来
  audit.linkExecution(call.toolCallId, call.callId);
  return { content: await audits.exportCsv(call.input) };
});
```

- **只给低频出借工具设置 `deferLoading: true`。** 高频工具延迟后会多付一轮
  `tool_search` 往返。
- 从第一轮起，延迟工具不进 `tools[]`，其一行摘要（自动取 `description` 第一句，最多
  160 个字符，无单独 `shortHint` 字段）列在 `tool_search` 的描述里。模型通过
  `tool_search("select:NAME")` 取回完整 schema，再经 `tool_call`（或按原名直调）
  调用，`tools[]` 保持逐字节不变以稳住 Prompt Cache。
- 本轮缺少内置的 `tool_search` 或 `tool_call` 时，自动退回常驻。延迟工具不作为
  Script cell 的叶子出现。
- `tool:before`、`tool:after`、权限审批、Auto 审查以及 `endRun` / `handoff` 都作用在
  原工具名和原输入上。
- 出借工具统一经 `tool_search` 发现。运行上下文不再注入 Host 目录段；仅绑定出借工具、
  未绑定真实 MCP 服务器的 Run 不再暴露 `mcp_search`、`mcp_describe` 或 `mcp_call`。
- **`lease.request`（`kind: 'host_tool'`）的可选 `toolCallId`**：与同一次调用在
  `tool:before`、`tool:after` 和 `permission.toolCallId` 里看到的是同一个不透明字符串
  （经 `tool_call` 桥接调用时为 `<outerId>:<toolName>`）。客户端只做相等比较，不要解析
  它。`callId` 仍然是 `lease.complete` 的键。没有模型调用 id 的内部调用可能省略该字段；
  `host_tool_review` 和 `lease.call.get` 不增加此字段。

## 重连后保留租约

租约属于你的客户端实例，不属于某一条连接。

- 用同样的 `instanceId` 和 `instanceSecret` 重连，租约就还在。没有 `instanceSecret` 时，租约随每条连接结束。
- SDK 不会替你恢复租约。重连后，用 `kind` 和 `leaseId` 调用 `lease.resume`。工具租约随后会收到你不在时等着的调用。
- Host 重启后，`lease.resume` 报 `not_found`。用同一个 `requestId` 重新注册。
- 每个 key 请求和工具调用默认最多等 60 秒，你不在线的时间也算在内。Host 的 `KODAX_REVERSE_CALL_TIMEOUT_MS` 可以改这个默认值，`host_tool` 还可按工具设置独立 `timeoutMs`（`1_000`–`3_600_000` 毫秒）。key 请求到租约的 `expiresAt` 也会结束。
- Run 进行到一半时 Host 被替换，SDK 会在新 Host 上继续这个 Run。给 `connectKodaXHost` 传 `recoveryLeases: async (runId) => ({ credential: 'acme-keys' })`，继续的 Run 就能拿到你的租约。

`lease.call.get` 按 `callId` 告诉你一次工具调用的结果。Host 保留最近 1000 次调用：

| 状态 | 含义 |
|---|---|
| `waiting` | 还没发出，因为你的客户端不在线 |
| `sent` | 已发出，还没有回答 |
| `completed` | 已用结果回答 |
| `unknown` | 发出后连接断了、时间到了，或者你回答了错误 |
| `not_sent` | 发出之前时间就到了 |

一次调用绝不会发两次。在你自己的存储里记下 `callId`，让 `non_idempotent` 的工具可以安全重试。

## 启动子 Agent

子 Agent 在 Session 里处理自己的目标。你的后端像 Session 的主 Agent 那样启动它。

```ts
const { actorPath, turnId } = await host.call('actor.spawn', {
  requestId: createRequestId(), sessionId: session.id,
  taskName: 'audit', objective: 'Check the order totals in data/.',
  forkTurns: 'none',
  capabilities: { filesystem: 'read', network: false, canAskUser: false },
});
```

- `taskName` 给出路径 `/root/<taskName>`。名字已被占用时报 `conflict`。
- `forkTurns` 控制子 Agent 在后续 `followup` 轮次中回放多少轮它自己的历史：`all`（默认）、`none`，或正整数轮数；首次 `spawn` 始终仅从 `objective` 干净启动。
- `capabilities` 收窄子 Agent 能做的事：`tools`、`filesystem`（`none`、`read` 或 `write`）、`network`、`providers` 和 `canAskUser`。
  - `filesystem: 'none'` 排除本地文件读写工具与 shell 工具（`bash`、`run_skill_script`），保留非文件系统工具（例如 `network: true` 时的 `web_fetch` 或出借的 `host_tool`）。
  - `filesystem: 'read'`（同时也是 `spawn_agent({ read_only: true })` 的语义）排除内置文件写入工具（`write`、`edit`、`multi_edit`、`insert_after_anchor`、`undo`），保留只读检索与验证工具（在 Session 工具上限与权限模式允许时包含 `bash`）。
  - `filesystem: 'write'` 允许在父权限上限内编辑文件。
- 当 `full-access` 会话需要对子 Agent 实施严格零 shell 隔离时，可使用三条确定性防线之一：
  1. **会话级裁剪**：从 `SessionPolicy.tools` 中移除 `bash`，使主 Agent 与所有子 Agent 均不可见也不可调用 `bash`。
  2. **按子 Agent 白名单**：调用 `actor.spawn` 时传入 `capabilities: { filesystem: 'read', tools: ['read', 'glob', 'grep'] }`（或不含 `bash` 的显式工具白名单），同时保留主 Run 的 `bash`。
  3. **按子 Actor 扩展钩子**：在 `tool:before` 钩子中检查 `ctx.actorPath`，当 `ctx.actorPath !== undefined && ctx.name === 'bash'` 时返回拒绝原因（主 Run 不含 `actorPath`，因此主 Run 的 `bash` 不受影响）。
- 子 Agent 的一轮在 Session 的工具、时限和租约之内运行，也在 Host 的工具之内。
- `actor.followup` 给子 Agent 一个新目标。空闲的子 Agent 开始新的一轮（`started_turn`）。忙着的子 Agent 把它并入当前这一轮（`current_turn`）。`ifRevision` 是子 Agent 必须仍然处于的 actor `revision`。
- 两个方法的 `leases` 都按 [Run 用哪把 key](#run-用哪把-key) 的规则。出借的 key 只用于新的一轮；发给进行中的一轮，报 `invalid_params`。
- 停在上限的一轮，`terminationReason` 为 `'iteration_limit'`。

## 审批和提问

Run 可以停下来请求审批或等一个回答。Session 的 `interactions` 决定接下来怎样：

- `reject`：不问任何人。模型会被告知这一点，需要审批的工具调用不会运行。
- `wait`：连在这个 Session 上的每个客户端都看到请求。审批默认等 30 分钟（见[运行 KodaX Host](../deployment/host.zh-CN.md)）；提问一直等到有人回答。

`service` 连接不能回答，因为请求是问这个人的。要代表这个人回答，就在这个人自己的客户端里显示请求，这个客户端以 `user` 连接并调用 `interaction.respond`。Host 所在机器上的客户端是 owner，也可以回答。[编写客户端](host-client.zh-CN.md)里有调用示例。

权限请求带有 `toolName`、`reason`、`risk`、`inputPreview`；改文件时还带 `diff`，包括 `path`、`added`、`removed` 和 `unified` hunk。文件在工作区之外时没有 `path`。只有 owner 还会拿到 `hostPath`。

`allow_session` 和 `allow_always` 回答产生的授权，用 `permission.grant.list` 列出，用 `permission.grant.revoke` 收回；`service` 两个都能调用。Host 的安全日志把每次决定记为 `permission_decided`。

## 记忆

记忆是 Agent 关于这个人和项目记下的笔记。它在数据平面，所以每个角色都能用。

- 记忆的方法是 `memory.list`、`get`、`create`、`update`、`approve` 和 `forget`。`scope` 是 `user`（跟着这个人进入每个项目）或 `project`（由 `project` 指定）。
- Agent 推断出来的笔记是 `candidate`。只有 `active` 的笔记会被读进 Run。`memory.approve` 让笔记变成 active。forget 一条 candidate 就是拒绝它；forget 一条已经不在的笔记也算成功。
- 看起来像 key 或 token 的笔记，报 `invalid_params`，reason 为 `secret_in_note`。

```ts
const { note } = await host.call('memory.get', { scope: 'user', id: 'style' });
await host.call('memory.update', {
  requestId: createRequestId(), scope: 'user', id: 'style',
  ifRevision: note.revision, body: 'Prefers short answers.',
});
```

`ifRevision` 让修改只作用于你读到的那个版本，即笔记的 `revision`，一个字符串。期间被改过的笔记，报 `conflict`，reason 为 `revision_mismatch`。重新读取，再做决定。

## 设置、MCP 和扩展

设置平面是给这个人用的，所以 `service` 到达不了。后端改在每个 Session 上设置它需要的：策略，以及用 `session.settings.update` 设置模型、推理强度、权限模式和 `maxIter`。

`user` 连接可以改这个人的设置：`config.*`、自定义 provider、MCP server 和重新加载扩展。`config.update` 和 `session.settings.update` 接受 `ifRevision`，设置在你读取之后被改过时报 `conflict`。

`host.json` 里的 `userLocks` 从 `user` 连接拿走一些项。锁定项有 `providers`、`mcp`、`extensions`、`permissions` 和 `fullAccess`；各自固定什么见[运行 KodaX Host](../deployment/host.zh-CN.md#这个人的设置)。

- `server.tools` 里没有 `bash` 时，`mcpStdio` 自动生效。stdio server 随即被拒绝，reason 为 `tool_ceiling`。
- 被锁的调用报 `forbidden`，reason 为 `locked`。握手结果的 `locks` 列出生效的锁定项。锁只对 `user` 生效，所以 owner 和 service 拿到的 `locks` 是空的。
- 不管锁不锁 `user` 都拿不到的东西，列在同一节里。

## A2A

KodaX 双向支持 [A2A](https://a2a-protocol.org)，都用 `kodax a2a` 命令设置。

**调用其他 Agent。** `kodax a2a add <name> <cardUrl>` 添加一个远程 Agent。Host 把它注册为 Agent `external:<name>`。

- `--credential-env <NAME>` 从这个环境变量取 bearer token 发送。也可以改用 `--oauth-*` 这组参数设置 OAuth2 client credentials。
- `--effect none|read|write|unknown` 声明这个 Agent 可能改动什么。

**发布 Agent。** `kodax a2a expose [agent]` 发布默认 Agent，或者 `~/.kodax/agents` 里的一个 Markdown Agent。`--auth` 选择调用方怎么证明身份：

| `--auth` | 调用方发送 |
|---|---|
| `bearer-env`（默认） | `--token-env`（默认 `KODAX_A2A_TOKEN`）里的 token。调用方的身份是 `--principal`。 |
| `oauth2-jwt` | `--oauth-issuer` 签发的 access token，按 `--oauth-audience` 和 `--oauth-jwks-url` 校验。`--required-scope` 增加必需的 scope。 |
| `host` | 和 v2 客户端一样的 JWT，发到 Host 端口上的 `/a2a`。见[运行 KodaX Host](../deployment/host.zh-CN.md#在同一个端口上提供-a2a)。 |

- 没有 token 或 token 无效，回答 `401`。用 `oauth2-jwt` 时，token 有效但缺少必需的 scope，回答 `403` 和 `insufficient_scope`。
- `--workspace-mode managed|fixed`、`--workspace-root` 和 `--workspace-access none|read|write` 设置 Agent 在哪里工作。
- `kodax a2a serve` 在前台运行 Host，并在一个回环端口上提供 A2A，默认是 `127.0.0.1:8765`。
- A2A 服务不决定 Host 能否启动（ADR-093）。启动最多等它 3 秒。失败（端口被占用、任务存储被占用、`tasks.json` 不可读、Agent 绑定损坏）会成为 `host.get` 的 `integrations` 里 `a2a` 域的诊断，`code: 'activation-failed'`，并写明原因和修复方法。服务在 30 秒、60 秒、120 秒后重试，之后每 5 分钟一次，`a2a.json` 改动时立即重试。显示这条诊断即可，Host 仍然可用。
- 在代码里，`@kodax-ai/kodax/a2a` 提供 `discoverA2ARegistration`、`createKodaXA2AServer` 和 `safeA2AFetch` 等。

## ACP

`kodax acp serve` 在 stdio 上提供 Agent Client Protocol，给编辑器用。它运行在这台机器共用的 Host 上。选项有 `--cwd`、`--provider`、`--model`、`--effort`、`--thinking`、`--reasoning`、`--repo-intelligence`、`--repo-intelligence-trace` 和 `--permission-mode`（默认 `accept-edits`）。它默认以 `info` 级别把日志写到 stderr；`KODAX_ACP_LOG` 设置级别：`off`、`error`、`info` 或 `debug`。

保存 `session/new` 返回的 `sessionId`。首次输入会将草稿持久化到 Host。编辑器重连时，用 `session/load` 按时间顺序接收历史消息和工具调用，或用 `session/resume` 直接续聊。空草稿在 Host 重启后消失，收到 `-32002` 时可新建会话。`session/list` 支持按绝对 `cwd` 筛选和使用返回的游标翻页。加载时提供完整的 `mcpServers` 列表。续聊时省略该字段将保留配置，传入 `[]` 会清空。支持 stdio、HTTP 和 SSE。

`cwd` 按会话实际执行目录匹配，包括 SDK 指定的子目录。即使筛选后的当前页为空，只要返回了 `nextCursor`，就继续翻页。如果工具输出原文件已被清理，回放会显示带截断标记的预览并继续。

从 `configOptions` 读取 `mode`、`model` 和 `thought_level`。会话保留创建时的默认配置。打开会话时，ACP 会清除当前模型已不支持的显式档位。通过 `session/set_config_option` 选择 `provider/model` 后，按返回值刷新档位列表。普通模式与规划模式的档位分别校验，只清除新模型不支持的档位。登录或凭据失效返回 `-32000`，无效参数返回 `-32602`，403、429 和服务端错误返回 `-32603`。错误详情见 `error.data.details`。

`--append-system-prompt-file <path>` 在启动时读取 UTF-8 指令，并在创建或重新打开会话时应用。可以在这些请求的 `_meta` 中传入 `{"kodax":{"systemPrompt":{"append":"使用项目术语表。"}}}`。重新打开时省略该值会保留原有会话指令，传入空串会清除它。所有 prompt context 文本合计最多 32,000 个 UTF-16 代码单元。重复传入 `--skill-dir <绝对目录>` 可为当前会话发现技能，写入权限仍由原策略决定。

菜单中的 `/skill:<name>` 调用会话可见的用户技能。`/compact [指令]` 直接返回原生压缩结果。发送图片时使用 JPEG、PNG、GIF 或 WebP 的 MIME 类型和 base64 数据，每次最多 32 张，可同时附上文字。

## 外部 Agent

在 Host 上，外部 Agent 来自 A2A 配置。owner 用 `agent.registration.*` 管理它们的注册。没有外部 Agent 的 Host 对这些方法回答 `method_not_found`。

能启动子 Agent 的角色都能让外部 Agent 来跑子 Agent。先列出这个 Session 能用的：

```ts
const { items } = await host.call('actor.agents', { sessionId: session.id });
const partner = items.find(agent => agent.id === 'partner');
```

- 每一项带 `protocol`、`configurationRevision`、它跑的子 Agent 能被要求做什么（`control`），以及任务可能改动什么（`effects`）。
- `dispatch.status` 为 `dispatchable` 或 `degraded` 时 Agent 现在能接活；为 `busy` 时它的任务数到了上限，有任务结束后就能接；其余情况为 `unavailable`。`dispatch.reasons` 说明原因，供显示。
- `effects.remote` 为 `write` 或 `unknown` 的 Agent 只接带 `readOnly: false` 的活。给 `actor.agents` 传同样的 `readOnly` 就能看到。

```ts
const { actorPath, turnId } = await host.call('actor.spawn', {
  requestId: createRequestId(), sessionId: session.id,
  taskName: 'partner-review', objective: 'Review the order totals.',
  agent: { id: partner.id, ifRevision: partner.configurationRevision },
});
```

- Agent 只拿目标，用它自己的凭证。带 `agent` 时再发 `forkTurns`、`capabilities` 或 `leases`，报 `invalid_params`。
- Host 在子 Agent 开始前检查这个 Agent。不认识的 id 报 `not_found`；`configurationRevision` 变了报 `conflict`；Agent 忙报 `unavailable`，稍后重发；其他不能接活的情况报 `invalid_state`，带 `retryAfterMs` 时报 `unavailable`。
- 子 Agent 的读取、追加目标、发消息和中断用其他 `actor.*` 方法。owner 在一轮的 `metadata` 里读到是哪个 Agent 跑的（`agentId`、`readOnly`、`protocol`、`expectedConfigurationRevision`），在 `artifactDetails` 里读到它的产物。

要运行你自己的执行器平面，在你的进程里使用 `@kodax-ai/kodax/agent` 的 `createAgentExecutorPlane`。

## 同一台机器上的受信 Main

Host 旁边的应用，比如桌面外壳，用 `ensureKodaXHostClient` 连接。它是 `owner`，能到达每个平面。它和 service 一样设置 `policy`、`prompt`、`budget` 和 `leases`，还能回答审批。

旧的产品客户端 `ensureKodaXClient` / `connectKodaXClient` 用 `authorizeExecution` 选项（常用 `createExecutionProfile` 辅助函数构造）在 Main 进程里授权每个 Run。这个客户端已在 `v0.8.0-alpha.1` 移除。把这部分逻辑移到 Session 的 `policy` 和租约上；见[从 v1 客户端迁移](host-client.zh-CN.md#从-v1-客户端迁移)。
