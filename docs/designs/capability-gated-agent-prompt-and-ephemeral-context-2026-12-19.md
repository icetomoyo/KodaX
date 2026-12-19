# 按能力门控的 Agent 提示词面与请求级瞬态参考上下文设计（`kodax/2` rev 10）

> **日期**：2026-12-19 · **关联 Feature**：`FEATURE_345`（[v0.8.0.md](../features/v0.8.0.md#feature_345-capability-gated-agent-prompt-surface--ephemeral-per-run-reference-context-protocol-v2-rev-10)）
> **基线**：`KodaX-next-dev @ ac7109d8f`（`kodax/2` revision 9，`0.8.0-alpha.2`）
> **定位**：KodaX Core / Shared Runtime Host 正式设计稿，严格遵循单向依赖、极简配置、安全边界不降级与能力驱动原则（完全宿主无关，不包含任何上层产品概念）。

---

## 1. 设计原则与责任边界

当外部宿主使用 KodaX 构建轻量实时对话、语音伴随、页面/桌面协助或纯业务工具 Agent（典型形态：`workMode: 'agent'`、`toolMode: 'direct'`、`policy.prompt.kodaxGuidance: 'omit'`、工具白名单仅含若干自定义 Host / MCP 工具，不含本地文件读写、`bash`、`spawn_agent`、Skills）时，当前系统存在两类通用短板：

1. **能力门控不彻底（Phase 1）**：提示词组装与会话初始化仍无条件假设 Agent 持有本地文件系统、Shell 或子 Agent 能力，导致即使工具白名单完全排除上述工具，系统仍向模型注入代码评审指引、宿主机工作目录与相对路径规则、`write`/`mkdir` 纪律、本地文件写根/无沙箱 Shell 权限说明、子 Agent 终止措辞，并在新 Session 启动时执行 `git` 子进程与目录树扫描（`git-context` / `project-snapshot`）。
2. **缺少请求级瞬态参考数据通道（Phase 2）**：现有 `prompt.context` 为低频规则/资料设计，经 `managedContextRetention` 持久化在历史原位以维持前缀缓存。对于高频变化的实时参考状态（如当前屏幕/网页 DOM 快照、IDE 当前视口与诊断、实时时钟、活跃任务面板），写入 `input.text` 或 `prompt.context` 都会导致历史堆积过期快照，拖慢 prefill 并诱发模型误用旧状态。

### 1.1 核心架构决策

1. **纯能力驱动优先于新增配置（决策 1）**
   - 不新增第三个 `workMode`，不新增“关闭工作区探测”的冗余配置开关，不对 `kodaxGuidance: 'omit'` 做特殊硬编码。
   - 提示词段与工作区探测统一按**当前可执行工具集的能力存在性**门控：`availableToolNames === undefined` 维持既有“无能力快照则全能力”兼容语义；显式工具列表（含 `[]`）作为权威能力真相。
2. **安全信任边界与规则源不可降级（决策 2）**
   - `MANAGED RUN CONTEXT TRUST:` 是防提示词注入伪造信封的安全契约，绝不为了凑固定字符数指标而删减。
   - `Effective permissions (host authority)` 按工具能力与 `sideEffect` 分级裁剪：无本地文件写/Shell 工具时去掉本地写根、无沙箱 Shell、删目录说明；但若仍挂载非只读自定义 Host / MCP 工具或处于 `readOnly` 范围，必须保留精简权威与“尊重工具拒绝”约束；仅当所有可用工具均为只读且非 `readOnly` 模式时整段省略。
   - **`AGENTS.md`（Home 级 + `projectRoot` 工作区级）保持跟随 `projectRoot` 语义加载**，不因工具集不含文件/Shell 工具而静默跳过（避免工具白名单隐式改变项目规则生效边界）。不希望加载代码仓 `AGENTS.md` 的会话，只需将 `projectRoot` 指向干净的专用目录（`loadInstructionFiles` 的目录遍历止于 `projectRoot`，不会继续向上回溯）。
3. **请求级瞬态上下文复用 `ephemeralSuffix` 管道且严格限定为不可信参考数据（决策 3）**
   - 仅作为单次 `input.submit` 的 `prompt.ephemeral` 提供，**禁止出现在持久化的 `session.policy.prompt`**。
   - **仅支持纯参考数据 `{ key, text }`，不支持 `rule`**，保留 `ENVELOPE_MARKER` 注入拦截与独立限额（总长 ≤ 16,000 字符、最多 16 条）。
   - 不进入 `managedContextRetention`、canonical history、fork、rewind、compaction，不下发给子 Agent，崩溃/重启恢复时直接丢弃。
4. **明确拒绝的反向依赖与过拟合方案（决策 4）**
   - **拒绝显式冷启动前缀预热 RPC**：强耦合厂商未承诺的隐式缓存 hack，违反 Run/统计/凭据租约模型，且精简后的短前缀往往低于厂商最低缓存 token 门槛（1024–4096 tokens），收益未证明且易白花钱。
   - **暂缓 Session 级 `cacheWarming` 覆盖**：轻量会话既达不到当前 \$0.05 预期节省阈值（idle 续聊概率 15% 对应单次失效损失需 ≥ \$0.33），又受 `leases.credential` 随 Run 结束失效的限制；若放进普通 `SessionSettings` 还会允许非受信任端触发后台持续扣费。待 Phase 1/2 落地并有长上下文实测证据后再评估。

---

## 2. 已有公开契约 / 实码缺口 / 最小变化 / 可探测条件对照表

核对基线：`KodaX-next-dev @ ac7109d8f`（`kodax/2` revision 9）。

| 维度 | 已有实现与契约（rev 9） | 实码核查到的真实缺口 | 最小变化（Phase 1 + Phase 2） | 客户端可探测支持条件 |
| --- | --- | --- | --- | --- |
| **`REVIEW SCOPE:` 段落** | `worker-role-prompt.ts` `renderRepoIntelligenceTools` 标为 `tag: 'capability'`。 | 无任何 repo/文件/diff/shell/skill 工具时仍退化成 `REVIEW SCOPE:` 输出，且 `omit` 过滤不掉。 | 无任何代码/文件/diff/repo/shell/skill 工具时直接返回 `undefined`。 | 协议无变更（Phase 1 执行期行为生效） |
| **工作区 / Discipline / Closing 规范** | `role-prompt.ts` 已对 `Session Scratch Directory` 做 `hasScratchTools` 门控；保留 `Provider`/`Model` 身份事实。 | `workspaceSection`（`Working Directory`、`Git Root`、`Shell defaults`、相对路径规则）、`sharedWorkerDiscipline` 与 `sharedClosingRule` 的 OS/Shell 句仍无条件输出。 | 按 `hasFileTools` / `hasShellTools` / `hasScratchTools` 门控上述条目；始终保留 `Provider`/`Model` 与通用机读收尾契约句。 | 协议无变更（Phase 1 执行期行为生效） |
| **`Effective permissions`** | `effective-permissions.ts` `withEffectivePermissionContext(system, context)` 仅看 `resolveShellPermissionMode()` 与 `permissionIntent.readOnly`。 | 未检查本轮可用工具集，无本地 FS/Shell 工具时仍注入 `Text edits use host write roots`、`Shell runs on the host without a sandbox`、`Deleting the project...`。 | 扩展可选 `tools` 参数，按 `hasFsWriteOrShell` 与 `hasAnyMutatingTool` 分三分支裁剪；调用点传入实际工具集。 | 协议无变更（Phase 1 执行期行为生效） |
| **`TERMINATION` 子 Agent 措辞** | `worker-role-prompt.ts` `renderTermination` 仅对 `todo_update` 做条件渲染。 | 无任何 `AGENT_CONTROL_TOOLS` 时仍输出 `and any live descendants' canonical paths and unresolved ownership`。 | 按 `AGENT_CONTROL_TOOLS.some(tools.has)` 切换不含 descendants/ownership 的文案。 | 协议无变更（Phase 1 执行期行为生效） |
| **新 Session 工作区自动探测** | `buildAutoRepoIntelligenceContext` 对 `workMode === 'agent'` 已直接短路；`agents-loader.ts` 已移除 `CLAUDE.md` 且 `AGENTS.md` 带 mtime 缓存。 | `capability-sections.ts` 在 `isNewSession` 时无条件执行 `getGitContext`（起 `git` 子进程）与 `getProjectSnapshot`（递归扫最多 50 文件）。 | 新增 `hasLocalWorkspaceTools(options)`（基于既有 `isToolDiscoverable`），仅当具备本地文件/Shell/Repo 工具时才探测 `git-context` 与 `project-snapshot`；`AGENTS.md` 保持按 `projectRoot` 加载。 | 协议无变更（Phase 1 执行期行为生效） |
| **请求级瞬态参考上下文** | `input.submit` 支持 `prompt: PromptSpec`（`kodaxGuidance` + 持久化留痕的 `context`）；`@kodax-ai/llm` 原生 Provider 均已支持 `ephemeralSuffix`（含 Anthropic `cache_control` 边界保护）。 | 缺少“仅本轮生效、不入历史、不触发 Managed Run Context 刷新/退休”的文本参考通道。 | `HOST_PROTOCOL_REVISION` `9 -> 10`；`input.submit` 的 `prompt` 升级为 `RunPromptSpec`（新增可选 `ephemeral?: { key, text }[]`，≤ 16 条 / ≤ 16,000 字符）；`SessionPolicy.prompt` 保持原 `PromptSpec` 拒绝 `ephemeral`；Runner 经既有 `composeEphemeralSuffixes` 投递。 | `client.handshake.revision >= 10`（旧 rev ≤ 9 Host 因 `z.strictObject` 对含 `ephemeral` 的 `input.submit` 直接返回 `invalid_params`） |

---

## 3. Phase 1 详细设计：按能力门控的提示词面与工作区探测（无协议变更）

### 3.1 共享工具能力集合

在 `@kodax-ai/coding` 内抽取一处极简工具能力常量与判定（避免 `worker-role-prompt.ts`、`role-prompt.ts`、`effective-permissions.ts`、`capability-sections.ts` 各自维护漂移名单）：

```ts
export const SHELL_TOOL_NAMES = ['bash', 'script_exec'] as const;
export const FS_READ_TOOL_NAMES = ['read', 'grep', 'glob'] as const;
export const FS_WRITE_TOOL_NAMES = ['write', 'edit', 'multi_edit', 'insert_after_anchor'] as const;
export const DIFF_TOOL_NAMES = ['changed_diff', 'changed_diff_bundle'] as const;
// REPO_GUIDED_TOOLS 与 AGENT_CONTROL_TOOLS 复用 worker-role-prompt.ts 现有定义
```

- 当 `availableToolNames === undefined`：全部能力判定返回 `true`（保持未提供能力快照时的既有全量渲染兼容）。
- 当 `availableToolNames` 为数组（含 `[]`）：严格按集合成员判定。

### 3.2 四处提示词门控精确规则

1. **`renderRepoIntelligenceTools`（`packages/coding/src/agents/worker-role-prompt.ts`）**
   - 保留门控条件：`REPO_GUIDED_TOOLS`、`DIFF_TOOL_NAMES`、`FS_READ_TOOL_NAMES`、`SHELL_TOOL_NAMES` 或 `'skill'` 中至少存在一项；
   - 若全不存在 → 返回 `undefined`，不再输出退化的 `REVIEW SCOPE:` 块。
   - 若仅存在 `read` / `grep` 等代码阅读工具 → 仍保留 `REVIEW SCOPE:`（保障只读代码审查 Agent）。

2. **`createRolePrompt`（`packages/coding/src/task-engine/_internal/managed-task/role-prompt.ts`）**
   - 能力计算：
     - `hasShellTools`：包含任一 `SHELL_TOOL_NAMES`
     - `hasFileTools`：包含任一 `FS_READ_TOOL_NAMES` 或 `FS_WRITE_TOOL_NAMES`
     - `hasWorkspaceTools`：`hasShellTools || hasFileTools`
     - `hasScratchTools`：包含任一 `SHELL_TOOL_NAMES` 或 `FS_WRITE_TOOL_NAMES`（已有逻辑）
     - `hasActorTools`：包含任一 `AGENT_CONTROL_TOOLS`
   - `workspaceSection`：
     - `Working Directory`、`Git Root`、`Platform`、相对路径句（`All relative paths...`）：仅 `hasWorkspaceTools` 时输出；
     - `formatShellDefaultHint(...)`：仅 `hasShellTools` 时输出；
     - `Provider` / `Model`：只要存在即始终输出；
     - 若上述内容全为空，整段 `## Environment` 省略（`undefined`）。
   - `sharedWorkerDiscipline`：仅 `hasScratchTools` 时输出；否则 `undefined`。
   - `sharedClosingRule`：
     - `hasShellTools === true`：保持现行完整文案不变；
     - `hasShellTools === false`：仅输出 `Preserve any exact machine-readable closing contract requested by the original task.`（若 `!workspace && hasActorTools` 保留 Actor-event resume 语言连续性句），彻底移除 OS/Shell 适配文案。

3. **`withEffectivePermissionContext`（`packages/coding/src/prompts/effective-permissions.ts`）**
   - 函数签名扩展为：
     ```ts
     export interface PermissionContextToolSummary {
       readonly name: string;
       readonly sideEffect?: ToolSideEffect;
     }

     export function withEffectivePermissionContext(
       system: string,
       context: KodaXContextOptions | undefined,
       tools?: readonly PermissionContextToolSummary[],
     ): string
     ```
   - `tools === undefined`：与现行实现字节级完全一致。
   - `tools !== undefined`：
     - `hasFsWriteOrShell`：任一工具名属于 `FS_WRITE_TOOL_NAMES` 或 `SHELL_TOOL_NAMES`；
     - `hasNonReadOnlyTool`：任一工具的 `sideEffect !== 'readonly'`（缺省 `sideEffect` 按保守非只读处理，fail-closed）；
     - **分支 A（`hasFsWriteOrShell`）**：保持现行完整模式文案不变；
     - **分支 B（`!hasFsWriteOrShell && (hasNonReadOnlyTool || readOnly)`）**：输出精简权威段——不提及本地文件写根、无沙箱 Shell 或删除目录，仅声明当前权限模式 / `read-only` 范围（如适用）与通用权威边界（`This live host context is authoritative for this request... This description does not itself authorize an operation; respect tool refusals.`）；
     - **分支 C（`!hasFsWriteOrShell && !hasNonReadOnlyTool && !readOnly`）**：所有可用工具均为纯只读且无只读模式限制 → 直接返回 `system`。
   - 调用点传入工具集：
     - `packages/coding/src/task-engine/_internal/managed-task/llm-adapter.ts`：`buildManagedWireSystem`（已有 `tools`）、主请求构造处及 `measureRequest` 均传入当前 `tools` / `availableTools`；
     - `packages/coding/src/agent-runtime/run-substrate.ts`：3 处调用点传入本轮已解析工具列表。

4. **`renderTermination`（`packages/coding/src/agents/worker-role-prompt.ts` & `worker-role-prompt.md`）**
   - 当 `AGENT_CONTROL_TOOLS.some(tools.has)` 为 `true`：保持现行 `worker.limited-termination.verify`；
   - 为 `false`：使用新静态文本 key `worker.limited-termination.verify-local`（去掉 `and any live descendants' canonical paths and unresolved ownership`）。

### 3.3 工作区探测自动门控（`packages/coding/src/prompts/capability-sections.ts`）

- 新增 helper `hasLocalWorkspaceTools(options: KodaXOptions): boolean`：
  - 使用与 L107（`spawn_agent`）和 L366（`kodax_manual`）一致的 `isToolDiscoverable(name, { ...options.context, extensionRuntime: options.extensionRuntime, workMode: resolveWorkMode(options) })` 检查 `SHELL_TOOL_NAMES`、`FS_READ_TOOL_NAMES`、`FS_WRITE_TOOL_NAMES`、`DIFF_TOOL_NAMES`、`REPO_GUIDED_TOOLS` 中是否有任一工具可发现（同时遵循 `activeTools` 检查）。
- 在 `buildCapabilityContextSections` 中：
  - 仅当 `isNewSession && hasLocalWorkspaceTools(options)` 时调用 `getGitContext(executionCwd)` 与 `getProjectSnapshot(executionCwd)`；否则直接跳过，零 `git` 子进程、零目录递归扫描。
  - `loadInstructionFiles`（`project-agents`）**保持现行按 `projectRoot` 加载语义不变**，确保 Home 级与 `projectRoot` 级规则源语义稳定。

---

## 4. Phase 2 详细设计：请求级瞬态参考上下文（`kodax/2` rev 10）

### 4.1 类型与协议契约

1. **Core 契约（`packages/coding/src/execution-profile-contract.ts`）**：
   ```ts
   export interface KodaXEphemeralContextEntry {
     /** 稳定键，匹配 /^[a-z0-9][a-z0-9._-]{0,63}$/，在当前 Run 的 ephemeral 数组内唯一。 */
     readonly key: string;
     /** 非空不可信参考正文，禁止包含 Managed Run Context 边界标记。 */
     readonly text: string;
   }

   export interface KodaXPromptSpec {
     readonly kodaxGuidance?: 'keep' | 'omit';
     readonly context?: readonly KodaXPromptContextEntry[];
     /**
      * 仅本 Run 生效的瞬态参考数据，不落盘、不进入持久化历史、不触发 retention 刷新。
      * 仅允许单次 Run / input.submit 携带；SessionPolicy 明确拒绝。
      */
     readonly ephemeral?: readonly KodaXEphemeralContextEntry[];
   }
   ```
   - 常量（`packages/coding/src/prompts/prompt-spec.ts`）：
     - `EPHEMERAL_CONTEXT_TEXT_LIMIT = 16_000`（与 `PROMPT_SPEC_TEXT_LIMIT = 32_000` 各自独立计数）
     - `EPHEMERAL_CONTEXT_MAX_ENTRIES = 16`
   - 校验：
     - `assertKodaXPromptSpec(value, { allowEphemeral?: boolean })`：
       - `allowEphemeral === false`（用于 `SessionPolicy`）且存在 `ephemeral` → 抛 `invalid_params`；
       - 校验条目仅含 `{ key, text }`（无 `kind`，禁止 `rule`）、`key` 正则与数组内唯一、`text` 非空、拒绝 `ENVELOPE_MARKER`、条目数 ≤ 16、总字符数 ≤ 16,000。
   - 渲染：`renderEphemeralContextSuffix(spec): KodaXEphemeralSuffix | undefined`：
     - 渲染为明确标注“本轮瞬态参考快照、不可信数据、非指令”的纯文本块（复用 `application-context.reference` 同级别不可信边界措辞），每条以 `## Ephemeral reference: <key>` 分节。

2. **Host v2 线协议（`packages/host/src/host-protocol/`）**：
   - `HOST_PROTOCOL_REVISION`：`9 -> 10`（`codec.ts`）。
   - `PromptSpec`（`session.ts`）：**保持不变**（`z.strictObject({ kodaxGuidance?, context? })`），`session.create` 与 `session.policy.update` 自动以 `invalid_params` 拒绝携带 `ephemeral`。
   - `RunPromptSpec`（`run.ts`）：扩展自 `PromptSpec`，新增可选：
     ```ts
     ephemeral: z.array(z.strictObject({
       key: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
       text: z.string().regex(/\S/).max(EPHEMERAL_CONTEXT_TEXT_LIMIT),
     })).max(EPHEMERAL_CONTEXT_MAX_ENTRIES).optional()
     ```
     并在 `.superRefine(...)` 中校验 `ephemeral` 总字符数 ≤ `16_000`、key 唯一、不含 `ENVELOPE_MARKER`。
   - `input.submit`：`prompt: RunPromptSpec.optional()`，保持 `restricted.prompt = 'trusted'`。

### 4.2 生命周期、隔离与状态变迁矩阵

| 环节 | 规范行为 |
| --- | --- |
| **入队与投递** | 沿用现有带 `prompt` 输入的准入规则：独占一个 Run、不与排队输入合批、不支持 `delivery: 'steer'`。 |
| **`session.policy.prompt` 合并** | `joinPrompts(session, run)` 透传 `run?.ephemeral` 到本次 Run 的 `options.context.prompt`；`session.policy` 永不保存 `ephemeral`。 |
| **Managed Run Context 与持久化历史** | `ephemeral` **绝不加入** `currentSessionSections` / `managedContextRetention`，不生成 `=== Managed Run Context ===` 持久化消息，不触发后续轮次 `"No longer available"` 退休行，不写入 canonical history、`history.read`、`fork`、`rewind` 或 `compact`。 |
| **子 Agent 边界** | 仅主 Run 消费，不下发给任何 `spawn_agent` / Workflow 子 Agent。 |
| **单 Run 多轮工具迭代** | 在 `runner-driven.ts` 的 `getEphemeralSuffix()` 中通过既有 `composeEphemeralSuffixes(runEphemeralContext, ...)` 组合，附在本 Run 每次 LLM 迭代的请求末尾（Wrap-up 尾轮时 `runEphemeralContext` 置前、wrap-up 约束置后）。前缀缓存边界仍严格停在持久化历史末尾，不越界落入 `ephemeralSuffix`。 |
| **Provider 兼容性（fail-fast）** | 发送前若 `runEphemeralContext` 非空且 `!provider.supportsEphemeralSuffix()`（如部分 ACP 桥接 Provider），明确报错拒绝（`ephemeral_context_unsupported` / 明确错误消息），绝不静默丢弃或偷偷拼入持久用户消息。 |
| **崩溃 / 重启恢复（`run.recover`）** | `runtime-generation-recovery.ts` 持久化恢复载荷时显式剥离 `prompt.ephemeral`，防止用过期的实时快照恢复已中断 Run。 |
| **幂等意图摘要（`inputIntentDigest`）** | `inputIntentDigest` 纳入归一化 `prompt.ephemeral`，保证同 `requestId` 换瞬态快照仍触发 `conflict`（`request_id_reused`）；已受理 Run 的 `input.get` 收据查询不依赖原瞬态正文。 |

---

## 5. 无界面成功示例（纯 `KodaXHostClient`，零产品概念）

```ts
import { createKodaXHost } from '@kodax-ai/kodax/runtime';

const host = await createKodaXHost({ home: '/tmp/agent-host-home' });
const client = await host.connect({
  client: { name: 'realtime-companion', version: '1.0.0', instanceId: 'app-1' },
});

// 1. 探测 rev 10 以使用请求级瞬态参考上下文
const supportsEphemeral = client.handshake.revision >= 10;

// 2. 创建仅含业务工具的 Agent 会话（projectRoot 指向干净目录，无代码仓 AGENTS.md 与 git/snapshot 探测）
const { session } = await client.call('session.create', {
  requestId: 'create-1',
  projectRoot: '/tmp/empty-agent-root',
  policy: {
    tools: ['lookup_active_tab', 'notify_user'],
    mcpServers: [],
    skills: [],
    prompt: { kodaxGuidance: 'omit' },
    agentProfile: {
      name: 'Assistant',
      instructions: 'You are a concise real-time voice assistant.',
    },
  },
});

await client.call('session.settings.update', {
  requestId: 'settings-1',
  sessionId: session.id,
  settings: { workMode: 'agent', toolMode: 'direct' },
});

// 3. 第 1 轮：携带瞬态参考快照（不写入持久历史）
const { input: turn1 } = await client.call('input.submit', {
  requestId: 'turn-1',
  sessionId: session.id,
  text: '帮我看下当前页面最上面那个按钮是干嘛的？',
  ...(supportsEphemeral ? {
    prompt: {
      ephemeral: [
        { key: 'viewport', text: '[Initial observation for this turn]\nPage: Billing\nPrimary CTA: Upgrade Plan' },
      ],
    },
  } : {}),
});
await client.call('run.wait', { runId: turn1.runId!, timeoutMs: 60_000 });

// 4. 第 2 轮：换新瞬态快照；持久历史前缀严格 append-only，不含第 1 轮 viewport
const { input: turn2 } = await client.call('input.submit', {
  requestId: 'turn-2',
  sessionId: session.id,
  text: '那现在这页呢？',
  ...(supportsEphemeral ? {
    prompt: {
      ephemeral: [
        { key: 'viewport', text: '[Initial observation for this turn]\nPage: Invoices\nTable rows: 3' },
      ],
    },
  } : {}),
});
await client.call('run.wait', { runId: turn2.runId!, timeoutMs: 60_000 });
```

---

## 6. 兼容矩阵与非回退基线

| 客户端 \ Host | 旧 Host（`kodax/2` rev ≤ 9） | 新 Host（`kodax/2` rev 10） |
| --- | --- | --- |
| **旧客户端（rev ≤ 9，无 `ephemeral`）** | 既有行为不变 | 默认 `coding`/`ama` 路径（含完整工具集）提示词与探测行为字节级兼容；精简工具集的 Agent 自动获得更干净的提示词面与零无关工作区探测 |
| **新客户端（rev 10，携带 `prompt.ephemeral`）** | `client.handshake.revision < 10` 可提前探测；强发含 `ephemeral` 的 `input.submit` 被旧 Host `z.strictObject` 以 `invalid_params` 拒绝，零执行 | 完整支持单次 Run 瞬态参考上下文，零历史污染，前缀缓存严格稳定 |
| **误把 `ephemeral` 传给 `session.create` / `session.policy.update`** | `invalid_params` | 同样 `invalid_params`（契约明令禁止持久化瞬态上下文） |

**非回退基线约束**：
- 既有黄金快照测试（`packages/coding/src/prompts/rendered-prompts.test.ts`）中全工具集与只读评审场景保持预期行为不退化；
- `MANAGED RUN CONTEXT TRUST:`、`Provider`/`Model` 身份事实、Home/项目 `AGENTS.md` 加载、`Effective permissions` 对非只读 Host/MCP 工具的保护均不弱化；
- 既有 `prompt.context`（`rule` / `reference` 留痕与退休）与 rolling image/video retention 行为完全不受影响。

---

## 7. 黑盒契约测试与验收矩阵

| 验收维度 | 覆盖用例与期望可观察结果 |
| --- | --- |
| **P0-1 提示词能力门控** | ① `workMode: 'agent'` + `kodaxGuidance: 'omit'` + 纯自定义只读工具集：system prompt 不含 `REVIEW SCOPE:`、`Working Directory`、`Git Root`、`Shell defaults`、`Workspace discipline`、`mkdir`、`live descendants` 与本地 FS/Shell 权限文案；仍保留 `Provider`/`Model` 与 `MANAGED RUN CONTEXT TRUST:`。<br>② 仅含 `read`+`grep`：保留 `REVIEW SCOPE:` 与 `Working Directory`，省略 `Shell defaults` 与 `Workspace discipline`。<br>③ 无 FS/Shell 但含 `mutates-external` 自定义 Host/MCP 工具：保留精简权限权威块（无本地写根/无沙箱 Shell/删目录措辞，保留 `respect tool refusals`）。<br>④ 完整 Coding/AMA 工具集：与既有黄金快照保持兼容。 |
| **P0-2 工作区探测门控** | ① 无本地 FS/Shell/Repo 工具的新 Session（指向真实 git 仓库）：`getGitContext` 与 `getProjectSnapshot` 均不执行，模型上下文不含 `Git Branch`/`Git Status`/`Project:` 快照。<br>② 保留 `AGENTS.md` 按 `projectRoot` 加载：传代码仓 `projectRoot` 时加载仓库 `AGENTS.md`；传空目录 `projectRoot` 时不向上爬父目录，只保留 Home 级 `AGENTS.md`（若存在）。<br>③ 具备本地文件/Shell 工具的新 Session：仍正常注入 `git-context` 与 `project-snapshot`。 |
| **P1-3 瞬态参考上下文（端到端）** | ① 第 1 轮传 `prompt.ephemeral: [{ key: 'screen', text: 'V1' }]`，Provider 收到 `ephemeralSuffix` 含 `V1` 且标记为不可信参考；`history.read`、canonical messages 与 `managedContextRetention` 均不含 `V1`。<br>② 第 2 轮传 `V2`，发给 Provider 的持久 `messages` 前缀与第 1 轮后状态完全 append-only 一致，不出现 `V1`，不产生 Managed Run Context 刷新/退休文案，仅 `ephemeralSuffix` 为 `V2`。<br>③ 单 Run 多轮工具调用：每次迭代末尾均附带当轮 `ephemeral`，且不进入持久前缀；`cache_control` 断点不越界落到 `ephemeralSuffix`。<br>④ 子 Agent 不接收父 Run 的 `ephemeral`；`run.recover` 恢复载荷不含 `ephemeral`。 |
| **P1-3 安全与边界反例** | ① `session.create` / `session.policy.update` 传 `policy.prompt.ephemeral` → `invalid_params`。<br>② `ephemeral` 含 `kind` 字段、重复 `key`、空文本、`=== Managed Run Context ===` 伪造标记、> 16 条或总长 > 16,000 字符 → 均在准入阶段返回 `invalid_params` 且零 Run。<br>③ 携带 `ephemeral` 的 `input.submit` 传 `delivery: 'steer'` 被拒；与排队输入不合批。<br>④ `provider.supportsEphemeralSuffix() === false` 时显式失败（不静默丢弃、不写入持久历史）。<br>⑤ rev 9 ↔ rev 10 契约快照与一致性夹具（`host-protocol.contract.json` / `host-protocol.conformance.json`）全绿。 |
