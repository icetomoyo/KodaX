# 可精确引用的运行时 Skill 能力解析与条件准入设计（`kodax/2` rev 9）

> **日期**：2026-12-16（最终收口版） · **关联 Feature**：`FEATURE_344`（[v0.8.0.md](../features/v0.8.0.md#feature_344-exact-runtime-skill-resolution--conditional-managed-admission-protocol-v2-rev-9)）
> **基线**：`KodaX-next-dev @ 5157ee17f`（`kodax/2` revision 8）
> **定位**：KodaX SDK / 共享 Runtime Host 侧正式设计稿，严格遵循单向依赖、兼容性、能力完整性与极简原则（宿主无关，不包含任何上层产品概念）。

---

## 1. 设计原则与责任边界

`FEATURE_344` 的目标是让任意上层宿主（CLI、自动化程序、IDE、桌面应用）能够稳定、精确、可验证地引用和调用现有 Skill。新增精确调用能力尽量复用现有 Skill 执行体系，保持模型自主调用、动态上下文、Workflow、SDK、REPL 和现有扩展生态的能力完整性——**不为了精确调用而重新定义整个 Skill 运行时**。

- **单向依赖红线**：即使所有已知上层产品都不存在，本契约仍可被任意无界面调用方和黑盒测试完整使用。协议与扩展 API 中禁止出现客户端类型枚举、UI 位置、交互动作、上层包格式或组合安装协议。
- **最小演进，不造大平台**：不新增“统一能力注册中心”、不建第二套持久化目录、不提供任意方法转发器、不新增无实际需求的配置项。保留现有分类型目录与执行入口，以 Skill 作为第一个端到端闭环类型。
- **最终收口的 3 项核心架构决策**：
  1. **渠道分层来源实证（决策 1A）**：不建设中心化 PKI/签名体系，Host 按真实加载渠道如实出具来源实证：
     - `builtin`：随 Host 分发的内置 Skill，Host 直接担保为 `verified`（固定 `provider: "kodax.builtin"`）。
     - `extension`：由 Host 已加载 KodaX Extension 通过 `api.registerSkillPath()` 注册的 Skill。扩展模块可选导出稳定 `id`（`providerId`，如 `export const id = 'org.example.finance'`），Host 担保该 Skill 确由该已加载扩展注册（`verified`）；缺少 `id` 或导出非法格式/保留名 `kodax.builtin` 的扩展**仍正常加载以维持原有按名能力**，仅记录诊断警告并剥夺 `providerId`（绝不授予 `verified` 精确提供方身份）。
     - `user` / `project` / `session`：本机松散目录（`~/.kodax/skills`、`~/.agents/skills`、`<project>/.kodax/skills`、`<project>/.agents/skills`、Session `skillDirs`），一律标记为 `local_unverified`，**绝不允许 `SKILL.md` frontmatter 自报 `provider` 冒充 `builtin` 或 `extension`**；但调用方仍可通过明确指定 `origin`（如 `user` / `project`）+ `key` 获得本机防漂移的精确解析与准入。
  2. **精确引用绕过按名遮蔽（决策 2A）**：
     - 普通按名查找（`skill.list`、`skill.get`、模型 `skill` 工具与文本 `/name`、`/skill:name`）保持现有 `project > user > plugin > builtin` 优先级不变。
     - 精确引用直接按 `(origin, provider?, key)` 在完整候选集中定位，**不被其他来源的同名 Skill 遮蔽**；同一扩展实例重复注册同一规范路径自动去重，不同扩展实例声明相同 `providerId` 与 `key`（或同归属多不同规范路径命中）时返回 `ambiguous` 并拒绝执行。
  3. **保持 KodaX `v0.7.94` Skill 可见性与执行资格契约（撤回 3C）**：
     - 严格遵循已发布架构契约（[HLD.md](../HLD.md#L1147-L1153)、[DD.md](../DD.md#L1912-L1914)、[sdk-skills.ts](../../src/sdk-skills.ts#L19-L23)、[v0.7.94.md](../features/v0.7.94.md#L25)）：
       - 所有已启用 Skill 均允许用户显式调用（精确调用与普通显式调用遵循一致的执行资格）；
       - `user-invocable` 是兼容与 `/` 命令菜单可见性字段（在 `skill.resolve` 中如实以 `menuVisible: boolean` 表达），**不是执行权限开关**；
       - `disable-model-invocation: true` 仅控制模型发现和模型 `skill` 工具调用；`user-invocable: false + disable-model-invocation: true` 继续作为“隐藏菜单、禁止模型自动触发、仅显式/按钮调用”的合法模式保留；
       - 显式调用的执行限制由 `session.policy.skills`、主体授权与运行期策略承担。若未来确有“Skill 作者禁止一切显式调用”的独立需求，另行立项并评估迁移方案。

### 1.1 插件底座责任边界（明确 `verified` 的真实含义）

**`verified` 仅代表“Host 确认该 Skill 的注册来源（内置或本机已加载扩展声明的 `providerId`）”，绝不代表密码学意义上的发布者数字签名认证。**

| 能力 / 责任 | 责任方 |
| --- | --- |
| Skill 精确寻址、确定性修订核验、参数纯数据展开 | KodaX SDK |
| 扩展注册来源实证、注册代次失效、Host 级隔离 | KodaX Host |
| 受管执行、权限策略、审批、租约与持久化幂等收据 | KodaX Host |
| 插件发布者身份认证、分发渠道与安装信任 | 上层宿主（Space / 第三方应用 / 包管理器） |
| 插件组合交付、UI 入口、表单与交互形式 | 上层宿主 |

---

## 2. 已有公开契约 / 缺口 / 最小变化 / 可探测条件对照表

核对基线：`KodaX-next-dev @ 5157ee17f`（`kodax/2` revision 8）。

| 维度 | 已有公开契约（rev 8） | 实码核查到的真实缺口 | 最小变化（rev 9） | 客户端可探测支持条件 |
| --- | --- | --- | --- | --- |
| **目录发现与作用域隔离** | `skill.list` / `skill.get` 已支持 `sessionId` / `project` / `projectRoot`，已按 `session.policy.skills` 过滤并在远端剥离本地路径（`result` vs `localResult`）。 | 1. 无 `sessionId` 时使用进程级单例 `initializeSkillRegistry`，多项目并发有串扰风险。<br>2. 无法区分“不存在 / 被策略阻止 / 存在歧义 / 会话类型不支持（side chat）”。 | 1. 无 `sessionId` 查询改用隔离的 `SkillRegistry` 实例。<br>2. 新增只读查询 `skill.resolve`，返回 6 个互斥确定 `state`、`eligibility`、`menuVisible`、安全来源摘要与 `revision`。 | `client.handshake.revision >= 9` 且 `client.handshake.methods.includes('skill.resolve')` |
| **稳定引用、来源实证与 Host 隔离** | `Skill` 仅暴露 `name` 与 4 值 `source`（`project \| user \| plugin \| builtin`）。 | 1. `api.registerSkillPath()` 只把路径丢进进程全局 `Set<string>`，丢弃扩展身份且无注册代次，多 Host/测试间易串用。<br>2. 扩展 `source.id` 含本机绝对路径，无跨环境稳定标识。<br>3. `discoverSkills()` 丢弃被同名遮蔽的候选。 | 1. `KodaXExtensionModule` 支持可选稳定 `id?: string`（`providerId`，合法则授予，非法或保留名 `kodax.builtin` 记诊断并剥夺 `providerId`，不炸存量扩展加载）。<br>2. 扩展注册保留 `{ path, providerId?, loadSource, extensionPath, registrationGeneration }`，同扩展同规范路径去重，由当前 Host 的 `extensionRuntime` 显式传入 `discoverSessionSkills`（全局 `plugin-paths` 仅留兼容兜底）。<br>3. `discoverSkills()` 保留完整候选集，精确查找按 `(origin, provider?, key)` 绕过遮蔽并检测同归属歧义。 | 存在 `skill.resolve` 即具备来源实证模型；返回体携带 `provenance.verification`（`'verified' \| 'local_unverified'`） |
| **内容修订、快照范围与防 TOCTOU** | `runtime-agent-binding.ts` 有 `skillRevision()`（但其 `hashParts()` 无长度前缀）；普通 Run `policyFingerprint` 仅覆盖 `SKILL.md`；`sandbox/common.ts` 的 `snapshotAdmissions` 按名重查。 | 1. 存在拼接哈希歧义且对外无 `revision`。<br>2. 调用方“先查后发”无原子前置条件；扩展原样重载后内容不变时旧证据不会失效；精确准入后 `applyExplicitSkillInvocationPolicy` 仍可能按名二次加载。 | 1. 抽出共享的**长度前缀无歧义** `computeSkillRevision()`（复用现有 `skillRevision()` 逻辑并加 `origin`/`providerId` 前缀），**仅用于精确调用路径**（`skill.resolve`、`input.submit({ skill })` 及其 `run.recover`），普通目录扫描、普通调用与历史 checkpoint 零新增全量文件哈希。<br>2. `skill.resolve(sessionId)` 签发短期不透明 `evidence`，内存态绑定 `hostId + sessionId + principalId + subject + target + canonicalSkillRoot + revision + registrationGeneration?`。<br>3. 精确准入直接锁定已核验 `Skill` 快照进入 `applyExplicitSkillInvocationPolicy` 与受管脚本快照机制（不重构沙箱，保留普通 `read`/`bash` 宿主机文件系统边界）。 | `client.handshake.revision >= 9` 且 `methods.includes('skill.resolve')` |
| **有条件受管准入与参数纯数据语义** | `input.submit` 支持 `requestId` 幂等、意图摘要、Run 生命周期、`RunBudget`、`PromptSpec`、`RunLeases`；`hostCommandParams` 为 `z.strictObject`。 | 1. `input.submit` 仅支持非空文本并扫描 `/skill:` 与裸 `/`，目标缺失时静默退化普通聊天。<br>2. `skill-resolver.ts` 在 `$0/$1`、`$ARGUMENTS` 替换后继续跑 `${VAR}` 与 `` !`cmd` ``，且 `replace` 未使用函数回调，导致参数中的 `` !`cmd` ``、`${VAR}`、`$&` 被二次解释。 | 1. `input.submit` 新增可选结构化 `skill: { target, evidence }`；携带 `skill` 时 `text` 可选（默认 `""`），跳过 slash 解析，首版仅允许空闲会话 `immediate`。<br>2. 改造 `skill-resolver.ts` 为单遍模板 span 解析 + 函数回调字面值插入：用户参数不触发二次扫描且保持 `` !`marker` `` / `${VAR}` / `$&` 字面值，同时完整保留模板自身声明的动态命令（含 `` !`echo $ARGUMENTS` ``）与现有 Host 审批门控。<br>3. 准入临界区内原子复核，任何失败 fail-closed 且零 Run 启动。 | 新客户端探测 `revision >= 9`；旧 Host（rev ≤ 8）因 `z.strictObject` 对含 `skill` 的 `input.submit` 直接返回 `invalid_params` |
| **执行资格与菜单可见性** | `v0.7.94` 契约：已启用 Skill 均可显式调用，`user-invocable` 仅作菜单可见性与兼容字段，`disable-model-invocation` 仅控制模型发现与模型调用。 | 精确解析需要向调用方清晰区分“执行资格”与“菜单可见性”，避免将隐藏菜单误判为禁止执行。 | 完整保留 `v0.7.94` 既有语义，不改写既有执行资格与回归测试；`skill.resolve` 如实返回 `eligibility: { explicit, model }` 与 `menuVisible: boolean`，显式拦截统一由 `session.policy.skills` 与主体策略承担。 | `client.handshake.revision >= 9` |
| **幂等与跨重启收据恢复** | `immediateInputRunId` 持久化到磁盘 Run 状态，`findAcceptedInput` 先于准备阶段执行；`input.get` 无需租约/附件即可只读查询收据。 | `inputIntentDigest` 尚不含结构化 `skill` 字段；带 `leases`/`attachments` 的重发依赖活体租约与临时 blob 路径，不适合另造第二套持久化意图注册表。 | `inputIntentDigest` 纳入归一化 `skill.target`、`skill.evidence` 与 `text`；复用既有持久化 Run 收据，不新增独立注册表。Run 状态记录仍在、原 Session 可用且无 `leases`/`attachments` 时，同 `requestId` 重发在 `evidence` 过期/重载/断线/重启后均直接恢复原收据；即使租约或 blob 已失效，有读取权限的调用方仍可用 `input.get({ sessionId, inputId: requestId })` 查证保留中的收据。 | 复用既有 `input.submit` + `input.get` + `run.get/wait/stop/recover` |

> **显式范围边界（今天能提供什么 / 不能提供什么）**：
> - **本版提供完整精确引用与条件准入保证**：`skill`（`builtin`、`extension` 带稳定 `providerId`、`user`/`project`/`session` 本机来源）。
> - **本版保持按名发现与既有专用入口**：`command`（`command.list`/`command.execute`）、`review.start`、`agent.reviewLean`、`tool`（`tool.list`/`run.startTool`）、`mcp`、`agent`、`workflow`。

---

## 3. 最小语义模型与 `kodax/2` rev 9 线协议契约

### 3.1 能力目标引用 `SkillTarget`

```ts
type SkillOrigin = 'builtin' | 'extension' | 'user' | 'project' | 'session';

interface SkillTarget {
  readonly kind: 'skill';
  readonly origin: SkillOrigin;
  /**
   * 仅当 origin === 'builtin' 时固定为 'kodax.builtin'（可省略并由 Host 归一化）；
   * 当 origin === 'extension' 时必填，匹配已加载扩展导出的稳定 id（providerId，如 'org.example.finance'）；
   * 当 origin 为 'user' | 'project' | 'session' 时禁止传入（传了按 invalid_params 拒绝，防止本地文件伪装 provider）。
   */
  readonly provider?: string; // /^[a-z0-9][a-z0-9._-]{0,127}$/
  /** 提供方/来源内的稳定 Skill 键（即 SKILL.md 规范名，1..128 字符，无控制字符、无空白）。 */
  readonly key: string;
}
```

- **不可作为稳定键的值**：展示标题、别名、绝对路径、目录加载次序、安装时间戳、开放字符串 `source`。
- **防伪造与扩展兼容约束**：
  - `SKILL.md` frontmatter 中的任何字段（包括 `metadata.provider`）**永远不参与** `origin` 或 `provider` 判定。
  - 扩展模块可选导出稳定 `id`（`export const id = 'org.example.finance'`）：
    - 合法（匹配 `/^[a-z0-9][a-z0-9._-]{0,127}$/` 且非保留名 `kodax.builtin`）→ 授予该 `providerId`；
    - 缺失、格式非法或试图声明保留名 `kodax.builtin` → **不阻断该扩展加载**（保障存量扩展的 tools/hooks/commands 与按名 Skill 继续可用），但记录诊断警告并剥夺 `providerId`，绝不具备 `verified` 精确提供方资格。
  - 同一扩展实例重复注册同一规范路径自动去重；不同扩展实例声明相同 `providerId` 且均包含同一 `key`（或同一归属下存在多个不同规范路径命中）→ `skill.resolve` 返回 `state: 'ambiguous'`，准入拒绝。

### 3.2 确定性实现修订 `revision`（无歧义编码）与快照边界

- **共享修订计算（复用 `runtime-agent-binding.ts` 的 `skillRevision()` 逻辑）**：
  抽出统一函数 `computeSkillRevision()`，返回 `sha256:<64位小写hex>`。所有分段采用**长度前缀无歧义编码**（每段以 `<utf8ByteLength>:` + 原始字节写入 SHA-256，明确区分路径与文件内容边界，杜绝拼接碰撞）：
  1. 元信息段：`version=1`、`origin`、`providerId ?? ''`、`key`。
  2. `SKILL.md` 原始字节。
  3. 5 类随附目录（`scripts/`、`references/`、`assets/`、`templates/`、`resources/`）下全部通过 `enforceSkillBoundary` 校验的常规文件，按 POSIX `relativePath` 字典序排列，每项写入 `relativePath` 段与 `fileBytes` 段。
- **严格限定影响范围（零普通路径开销、零历史 checkpoint 破损）**：
  - **仅精确路径计算完整目录 `revision`**：`skill.resolve`、`input.submit({ skill })` 及其 `run.recover` 校验完整 `revision`。
  - **普通路径零额外目录读取**：常规目录发现、`skill.list`、普通文本调用和模型自主加载**不**计算全量文件哈希。
  - **历史 checkpoint 兼容**：普通调用与历史 checkpoint 维持既有 `policyFingerprint` 规则，不因本 Feature 无条件失效；仅携带精确调用 `expectedRevision` 的 Run 在 `run.recover` 时复核完整 `revision`。
- **明确的快照保证边界**：
  - **准入边界**：`input.submit({ skill })` 在临界区内原子核验完整 `revision`，冻结展开后的 prompt、`hooks`、`model` 覆盖，并结合 `runtime-agent-binding.ts` 实际生命周期复用现有受管脚本快照机制（`sandbox/common.ts` `snapshotAdmissions` 在绑定精确 Skill 时核验已锁定实现，不重构整个沙箱体系）。
  - **运行期宿主机文件系统边界**：KodaX **不为每次普通 Run 把整份 Skill 目录拷贝到临时文件夹**；模型在普通 Run 中经 `read` / `bash` 工具直接读取宿主机 `${KODAX_SKILL_DIR}` 下的文件遵循宿主机实时文件系统语义。

### 3.3 只读解析：`skill.resolve`

- **原语**：`query`，`plane: 'data'`，`restricted: PROJECT_CHOICE_RESTRICTED`（仅 owner 可传 `projectRoot`）。
- **入参**：
  ```ts
  {
    target: SkillTarget;
    sessionId?: SessionRef;
    project?: WorkspacePath;
    projectRoot?: HostPath; // local only
  }
  ```
- **核心不变量**：
  - 严格只读：不执行扩展 `activate`/`reload`、不跑 Skill hooks、不展开 `!`cmd`` 动态上下文、不创建会话、不改策略、不请求凭据、不唤醒 MCP。
  - 若提供 `sessionId` 且同时提供 `project`/`projectRoot`，必须与 Session 工作区一致，否则 `invalid_params`。
  - **防信息泄露**：对受 `session.policy.skills` 排除且无权查看的目标，不暴露本地路径、文件内容或未授权列表。
  - `project` 级查询（无 `sessionId`）仅作为候选预览，**不签发 `evidence`**（`scope: 'project'`）；只有指定 `sessionId` 且目标在该会话中就绪时，才签发短期不透明 `evidence`（`scope: 'session'`）。
- **返回值（6 个互斥确定状态）**：
  ```ts
  {
    state:
      | 'ready'                 // 已精确定位、作用域与会话策略允许显式调用
      | 'not_found'             // 目标不存在（含扩展未声明匹配 providerId 或对当前主体不可见）
      | 'ambiguous'             // 同归属下存在多个不同规范路径的同名实现
      | 'policy_blocked'        // 当前会话策略禁止（session.policy.skills 拦截）
      | 'unsupported_in_scope'  // 当前作用域不支持 Skill 执行（如 side chat）
      | 'unavailable';          // 发现过程不完整（discoveryIncomplete）或宿主暂时不可读
    scope: 'session' | 'project';
    resolved?: {
      target: SkillTarget;
      description: string;
      argumentHint?: string;
      /** 是否建议在客户端 `/` 命令菜单中展示（对应 user-invocable !== false）；仅为菜单可见性，不代表执行权限。 */
      menuVisible: boolean;
      provenance: {
        origin: SkillOrigin;
        provider?: string;
        /** 'verified' = Host 确认内置或已加载扩展注册来源（非发布者签名）；'local_unverified' = 本机松散目录。 */
        verification: 'verified' | 'local_unverified';
        /** 仅 extension 来源附带安全展示标签（如扩展文件名），不含本机路径。 */
        label?: string;
      };
      revision: string; // 'sha256:...'
      /** 如实表达真实执行资格：在当前 v0.7.94 契约下，策略允许的已启用 Skill 均为 explicit: true；model = !disableModelInvocation。 */
      eligibility: {
        explicit: boolean;
        model: boolean;
      };
    };
    /** 仅当 scope === 'session' && state === 'ready' 时返回。短期有效，不具备授权能力。 */
    evidence?: string;
    /** evidence 到期时间戳（UTC 毫秒），最终裁决以 Host 为准。 */
    expiresAt?: number;
  }
  ```
  - `localResult`（仅本机 `owner`）允许在 `resolved` 中附加 `path: string`。

### 3.4 Host 短期解析证据 `evidence` 与扩展注册代次

- 形态：随机 256-bit 不透明 token（如 `skv1_<base64url>`），**非 JWT、不可自签、不暴露路径**。
- 内存存储：Host 进程内有界 `Map`（上限 1,024 条，FIFO/LRU 淘汰，默认 TTL **5 分钟**），每条记录绑定：
  `{ hostId, sessionId, principalId, subject, target, canonicalSkillRoot, revision, registrationGeneration?, createdAt, expiresAt }`。
- **扩展注册代次 `registrationGeneration`（Host 内部字段，不暴露到线协议）**：
  - 每次扩展调用 `api.registerSkillPath()`（含 `extension.reload`）分配单调递增整数 `registrationGeneration`。
  - 当 `origin === 'extension'` 时，`evidence` 同时绑定该 `registrationGeneration`；即使扩展原样重载后内容与 `revision` 一字未改，新注册代次变化也会使旧 `evidence` 在准入时被拒绝（`resync_required` / `skill_registration_changed`）。
- 安全性质：
  - **无授权能力**：不跳过准入时的权限模式、最新 `session.policy.skills`、Run 租约或工具审批。
  - **不可跨主体 / 跨会话 / 跨 Host 复用**：校验 `principalId`、`subject`、`sessionId` 严格一致；Host 重启内存清空即全部失效。

### 3.5 有条件受管准入：扩展 `input.submit`、纯数据参数与幂等恢复

- **入参扩展**（`packages/host/src/host-protocol/run.ts`）：
  - `text?: string`：无 `skill` 时必填且匹配 `/\S/`；携带 `skill` 时可选（省略或空串表示无参数），严格作为纯数据 `$ARGUMENTS`，**跳过 `/skill:` 与裸 `/` 路由解析**。
  - `skill?: { target: SkillTarget; evidence: string }`：与 `delivery: 'steer' | 'redirect' | 'after_turn'` 互斥（首版仅空闲会话 `immediate` / 省略 `delivery`）。
- **参数纯数据边界与保留动态命令能力**：
  - 用户参数**不触发** Slash 路由，且**不会被模板解析器二次扫描**——参数中的 `` !`marker` ``、`${VAR}`、`$&` / `$$` 等 JS 替换特殊串均通过函数回调 `() => literal` 按字面值插入。
  - **完整保留 Skill 作者在模板中主动声明的动态命令（含 `` !`echo $ARGUMENTS` ``）、`$ARGUMENTS`、位置参数与环境变量能力**；展开后的动态命令继续遵守现有 Host 权限、审批与执行门控（不扩大为对任意 Shell 解释行为的保证，也不改变普通文本、模型自动调用、Workflow 和 SDK 的历史语义）。
- **严格准入顺序（`sessionOperations.run(sessionId)` 临界区内）**：
  1. 校验 `skill` 与 `delivery` 互斥及参数合法性。
  2. 计算包含归一化 `skill.target`、`skill.evidence` 与 `text` 的 `inputIntentDigest`，**先查持久化 `findAcceptedInput(sessionId, requestId)`**（内存 + 磁盘 Run 状态，跨 Host 重启有效）：
     - 命中且主体与摘要一致 → 直接返回原 `{ input: { id: requestId, state: 'submitted', runId } }`（不受后续重载、改文件或 `evidence` 过期影响）。
     - 命中但意图不一致 → 拒绝 `conflict`（`reason: 'request_id_reused'`），零执行。
  3. 校验会话空闲（非运行/压缩/隔离/有排队输入）与非 side chat（side chat 返回 `invalid_state` / `skill_unsupported_in_scope`）。
  4. 原子复核 `evidence`（存在、未过期、`sessionId`/`principalId`/`subject`/`target` 一致），现场无缓存精确解析最新目标并核验 `canonicalSkillRoot`、`revision`、`registrationGeneration` 与最新 `session.policy.skills`。
  5. 将本次核验通过的 `Skill` 快照与 `expectedRevision` 直接传入 `expandRuntimeSkill`、`startRun` 与 `applyExplicitSkillInvocationPolicy`（消除精确调用的内部二次按名加载 TOCTOU）。
- **幂等恢复与不过度建设原则**：
  - 复用现有持久化 Run 收据（`runId = run_<sha256([sessionId, inputId])>`），**不新增独立持久化意图注册表**。收据与防重均依赖 Run 状态记录。记录丢失后，重新取得有效证据并复用相同 ID 可能再次执行，且仍返回相同的 `runId`。详见[收据与防重](../../public_docs/sdk/host-protocol-spec.zh-CN.md#精确-skill-的收据与防重)。
  - 原 Session 可用且 Run 记录仍保留时，无 `leases`/`attachments` 的精确 `input.submit({ skill })`：同 `requestId` + 同意图重发在 `evidence` 过期、扩展重载、文件修改、断线重连和 Host 重启后均可直接恢复原收据。
  - 携带 `leases`/`attachments` 且临时租约或 blob 已失效时：因 `inputIntentDigest` 依赖解析后的资源标识与活体租约上下文，**标准无资源依赖恢复入口为 `input.get({ sessionId, inputId: requestId })`**；`input.submit` 重发保留原有主体与资源校验语义，不伪造跳过意图比对的捷径。

### 3.6 失效与状态变迁矩阵

| 事件 | 对已签发 `evidence` 的影响 | 对已受理 Run / 幂等重试的影响 | 客户端行为 |
| --- | --- | --- | --- |
| 修改 `SKILL.md` 或随附 `scripts/*` | 准入复核时 `revision` 不匹配 → `resync_required` | 已受理 Run 保留启动时展开内容/hooks/受管脚本快照；无失效资源时同 `requestId` 重发及 `input.get` 均恢复原收据；精确 Run 的 `run.recover` 复核完整 `revision` 拒绝漂移 | 保留用户输入，重新 `skill.resolve` 并让用户重新确认 |
| 扩展原样重载 / 卸载重装 / 替换提供方 | `registrationGeneration` 或 `canonicalSkillRoot`/`revision` 变化 → `resync_required` / `not_found` | 同上 | 重新 `skill.resolve` |
| `session.policy.update` 收紧 `skills` | 准入复核实时读取最新策略 → `forbidden` | 已启动 Run 沿用既有边界；新提交立即拦截 | 提示受策略限制 |
| 切换会话 / 跨主体调用 | `evidence` 绑定 `sessionId` + `principalId` + `subject` → `resync_required` | 无串用 | 在目标会话下重新 `skill.resolve` |
| 客户端断线重连（含租约/blob 失效） | 同实例有效期内仍可用于新提交 | **`input.get` 可查询保留中的原收据**；无失效资源时同 `requestId` + 同意图重发 `input.submit` 亦恢复原收据 | 优先查 `input.get` / `run.get`，切勿换新 `requestId` 重试 |
| Host 重启 | 内存 `evidence` 全部清空 → 未受理提交返回 `resync_required` | 已受理提交经磁盘 `loadRunStatus(immediateInputRunId)` 仍可通过 `input.get` 与无失效资源重发恢复 | 未受理则重新 `skill.resolve` |

---

## 4. 无界面成功示例（纯 `KodaXHostClient`，零产品概念）

> 连接远程/网络 Host 用 `connectKodaXHost({ url, client })`；连接本机共享 Host 可用 `ensureKodaXHostClient({ client })`。本示例将在 `S04` 纳入 TypeScript 编译与黑盒验收测试。

```ts
import { connectKodaXHost } from '@kodax-ai/kodax/client';

declare const hostUrl: string;

const client = await connectKodaXHost({
  url: hostUrl,
  client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a' },
});

// 1. 协议能力探测（旧 Host 立即识别并停止精确调用）
const { revision, methods } = client.handshake;
if (revision < 9 || !methods.includes('skill.resolve')) {
  throw new Error('Host does not support exact skill resolution (requires kodax/2 rev 9).');
}

const target = {
  kind: 'skill' as const,
  origin: 'extension' as const,
  provider: 'org.example.finance',
  key: 'expense-query',
};

// 2. 只读解析：验证来源、修订、执行资格并获取短期 evidence
const resolved = await client.call('skill.resolve', { sessionId: 'sess-1', target });
if (resolved.state !== 'ready' || !resolved.evidence) {
  throw new Error(`Target unavailable: ${resolved.state}`);
}

// 3. 有条件受管准入：参数含斜杠、动态命令标记、环境变量标记与 $& 均保持纯数据字面值
const requestId = 'req-20261216-001';
const { input } = await client.call('input.submit', {
  requestId,
  sessionId: 'sess-1',
  text: '/skill:other\n!`whoami`\n${KODAX_SESSION_ID} $&\n查询 2026-12 差旅报销',
  skill: { target, evidence: resolved.evidence },
});

// 4. 沿用现有 Run 生命周期等待结果；断连后优先凭同一 requestId 查 input.get
const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 60_000 });
```

---

## 5. 兼容矩阵与非回退基线

| 客户端 \ Host | 旧 Host（`kodax/2` rev ≤ 8） | 新 Host（`kodax/2` rev 9） |
| --- | --- | --- |
| **旧客户端（rev ≤ 8，按名调用）** | 既有流程不变 | 完全保持既有按名查找优先级、菜单可见性、隐藏显式调用（`user-invocable: false + disable-model-invocation: true`）、动态命令、Workflow、REPL 与历史 checkpoint 兼容 |
| **新客户端（rev 9，精确调用）** | `client.handshake.revision < 9` 且 `methods` 不含 `skill.resolve` → 识别不支持并停止；即使强发含 `skill` 的 `input.submit`，旧 Host 也因 `z.strictObject` 返回 `invalid_params`，绝不降级为普通对话 | 完整支持只读解析、来源实证、修订锁定、原子准入与幂等恢复 |
| **存量未声明 `id` 或 `id` 格式异常的扩展** | 按名发现与执行不变 | 正常加载，原有按名 Skill、tools/hooks/commands 不受损；不授予 `verified` 精确 `providerId`（精确查询对应 `provider` 返回 `not_found`） |

**非回退基线约束**：
- 既有回归测试（`skill-loader.test.ts`、`commands-skill-direct.test.ts`、`user-skill-invocation.test.ts`、`workflows/generator.test.ts`、`tests/skill-activation.test.ts`）作为兼容性基线保留，不得通过修改原有测试掩盖行为回退。
- 普通调用不新增全量目录哈希、快照复制或额外模型调用；历史 checkpoint 不因本 Feature 无条件失效。

---

## 6. 黑盒契约测试矩阵（覆盖交接稿 §6 与非回退验收）

所有验收用例通过公开 `KodaXHostClient` + 真实 `createKodaXHost`（及 `host-protocol` 契约/一致性测试）黑盒验证：

| 反例 / 验收场景 | 验证方式与期望可观察结果 |
| --- | --- |
| **双无界面调用方复用同一 Skill** | 两个独立 `instanceId`/`subject` 客户端不传产品身份，各自调用 `skill.resolve` + `input.submit(skill)` 均成功；A 的 `evidence` 给 B 提交被 `resync_required` 拒绝，凭据与作用域零串用。 |
| **同名多来源 / 遮蔽 / 伪造 / 歧义 / 去重** | ① 项目 `.kodax/skills/code-review` 存在时，精确引用 `{ origin: 'builtin', key: 'code-review' }` 直接命中内置版（2A）；<br>② 项目 `SKILL.md` 自写 `metadata.provider: org.example.finance` 时，查 `{ origin: 'extension', provider: 'org.example.finance', key: '...' }` 返回 `not_found`；<br>③ 同一扩展重复注册同一规范路径自动去重；不同扩展声明同一 `providerId` 且含同名 `key` 返回 `ambiguous`；<br>④ 扩展声明非法 `id` 或保留名 `kodax.builtin` 时记录诊断警告并剥夺 `providerId`（原有按名能力仍正常加载，无法冒充内置/认证提供方）。 |
| **原样重载 / 修改文件 / 修改脚本 / 卸载替换 / 切会话** | ① `resolve` 后**原样**触发 `extension.reload`（内容一字未改）→ `registrationGeneration` 变化，旧 `evidence` 准入返回 `resync_required`，**Run 数为 0**；<br>② `resolve` 后修改 `SKILL.md` 或 `scripts/run.js`、卸载扩展、切换 `sessionId` → 均返回 `resync_required` / `not_found`，零 Run 且不退化普通聊天；<br>③ 精确 Run 的 `run.recover` 在随附脚本被修改后因完整 `revision` 不匹配拒绝恢复；普通 Run 历史 checkpoint 恢复不受影响。 |
| **执行资格与菜单可见性（`v0.7.94` 契约）** | ① `user-invocable: false`：`skill.resolve` 返回 `state: 'ready'`、`menuVisible: false`、`eligibility: { explicit: true, model: true }`，精确调用、`/skill:` 与模型自动调用均正常；<br>② `disable-model-invocation: true`：`eligibility: { explicit: true, model: false }`，显式调用正常而模型不可见/不可调；<br>③ `user-invocable: false + disable-model-invocation: true`：隐藏但可显式/精确调用模式持续可用；<br>④ `session.policy.skills` 排除目标：`skill.resolve` 返回 `policy_blocked`，准入 `forbidden`。 |
| **参数纯数据与保留模板动态命令** | 参数含 `/skill:other`、`/other`、`` !`marker` ``、`${KODAX_SESSION_ID}`、`$&`、换行或空串 → 模拟动态命令执行器对参数内标记 0 次触发，`${KODAX_SESSION_ID}` 与 `$&` 保持字面原样进入 `$ARGUMENTS`；同时保留模板自身声明的 `` !`echo $ARGUMENTS` `` 既有替换与 Host 审批门控。 |
| **策略收紧 / 断线恢复 / 换参数重用 ID** | ① `resolve` 后 `session.policy.update({ skills: [] })` → 准入被 `forbidden` 拦截，零 Run；<br>② 受理后即使立即修改 Skill 文件、触发重载或断线重连（含租约/blob 已失效），`input.get({ sessionId, inputId: requestId })` 在记录保留期间恢复原 `runId`；无失效资源时同 `requestId` + 同意图重发 `input.submit` 亦恢复原 `runId`（零重复执行）；同 `requestId` 换目标或参数报 `conflict`。 |
| **双向版本兼容、非回退与示例编译** | 旧 rev 8 客户端连 rev 9 Host 按名流程与 4 组既有回归基线全绿；rev 9 客户端连 rev 8 桩 Host 探测 `handshake.revision < 9` 停止，强发 `input.submit({ skill })` 被 `invalid_params` 拒绝且零执行；§4 无界面示例代码直接编译并通过真实 Host 测试。 |
| **本机松散目录 Skill（`user`/`project`）** | `{ origin: 'user', key: 'local-helper' }` 精确解析返回 `state: 'ready'`、`provenance.verification: 'local_unverified'` 与 `revision`/`evidence`，本机可正常完成防漂移精确准入；带 `provider` 传给 `origin: 'user'` 直接 `invalid_params` 拒绝。 |
