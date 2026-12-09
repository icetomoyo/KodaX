# KodaX Eval Guidelines

> **目的**：规定 KodaX LLM eval 的方法论与硬约束，控制实验成本、保证生产字节对齐与结论可审计。
>
> **最新修订（2026-12-09）**：清理历史 V1/早期专题噪音，沉淀 `script_exec` 7 模型三阶段实测（`v1`–`v5`，~650 calls）经验，对齐当前单循环 Worker + `toolMode: 'script'` + `packages/coding/src/prompts/text/**/*.md` 静态文本管线 + `benchmark/<name>.eval.ts` 工作流。

---

## 1. 核心原则

1. **一次 LLM 请求 = 一次可复核成果**
   - 固定 input（精确生产字节）+ 明确可观测行为（tool call / 结构形状 / 确定性执行结果）+ 单次或固定编排调用。
   - 禁止让 agent 自由跑完整 loop 再看 `exit 0` / `hit rate` 做 prompt 比较——多轮随机噪声会淹没 prompt 差异且成本失控。
2. **Eval 交付分析与建议，不交付单一布尔门槛**
   - 每次 A/B 必须回答 4 件事：① **任务是否有效**（无效标 `eval-invalid`，先修实验）；② **哪里提升、哪里回退**（分模型/用例/失败模式，不只报均值）；③ **回退归因**（`eval-design` / `provider-noise` / `prompt-regression` / `inconclusive`）；④ **工程建议**（`recommend-ship` / `recommend-iterate` / `recommend-revert` / `eval-invalid`），最终决策归 owner。
   - 不设“任一 alias × case 退化即一票否决”的僵硬数字门槛；由**当前主会话读取盲化配对 raw 证据做语义评审**，机械指标仅作诊断与防漂移依据。
3. **只重跑真正变化的最小集合**
   - 发现题目或 mock 失真时开新 `REVISION`（如 `v2` → `v3`），保留旧 raw 作诊断；仅改 scorer / rubric 时重读已落盘 raw，禁止重烧 generation token。

---

## 2. 三层实验金字塔（从低成本到高成本）

永远优先用上层；上层答不了再下沉：

| 层级 | 方式 | 单次成本 | 适用场景 | 强制要求 |
|---|---|---|---|---|
| **Layer 1** | 读代码 + 单测 | \$0 | 机制是否生效、配置覆盖、prompt 字节是否送达 API | **每个 LLM eval 必须先说明为何 Layer 1 无法回答** |
| **Layer 2** | Single-turn LLM probe（+ 本地确定性执行） | \$0.01–0.10 | 工具选择、输出整形、`script_exec` 代码质量、指令遵循 | 捕获下一响应/toolCalls，不展开 agent loop；`script_exec` 场景在隔离沙箱用确定性 Mock Leaf 本地执行并校验报错/字节/关键事实 |
| **Layer 3** | 编排式多轮（Choreographed，≤3 轮） | \$1–10 | 单轮无法复现的跨轮状态（如 compaction 后恢复） | 每轮输入与终止点由 harness 固定注入，禁无界 child/重试 |
| **Layer 3.5** | 端到端 Smoke | 较高 | 发布前连通性抽检（N≤3） | **严禁用于 prompt A/B 比较** |

---

## 3. 分级模型漏斗（2026-12 实测最佳实践）

**强模型单测通过 ≠ 全模型可发布**；相反，探索期直接开全量强模型池又太烧钱。推荐三段式漏斗：

1. **Stage 0 · 免费本地底线试跑（快速迭代，\$0）**
   - 优先用内部免费本地弱模型（如 `local/qwen4-35b`，35B MoE）跑 `n=2~3` 快速验题：确认 fixture 有区分度、mock 无漏洞、无协议退化（如跳过 `script_exec` 直调内部工具名），并收敛候选文案。
2. **Stage 1 · 弱/底线模型全量验证（防“利强伤弱”）**
   - 扩至 4 个弱/轻量档模型（如 `local/qwen4-35b`、`zhipu/glm53flash`、`mmx/m31flash`、`kimi` 或 `ark/v4flash`）。弱模型最容易暴露过度谨慎（如已知路径仍先多跑一轮 `glob`）、漏 `return`、滥用 `text()` 等退化。
3. **Stage 2 · 强模型最终验证（防“按葫芦起瓢”）**
   - 扩至 3+ 主力强模型家族（如 `zhipu/glm54`、`mmx/m4`、`ds/flash` 或 `ark/v4pro`）。强推理模型最容易暴露“对例外/括号细则过度推理”导致的反向回退。
4. **单模型异常补跑（`n=4` 消方差）**
   - 若 `n=2` 时仅 1 个模型出现回退而其余正向，**只给该模型补跑到 `n=4`**（复用已缓存样本 0–1），区分小样本随机抖动与真实回归，再下最终结论。
5. **行为中性重构例外（Hygiene Refactor）**
   - 纯语义等价的格式重排先过 Layer 1 等价 diff，再用 2-alias × 2-case × 3-run pilot 确认 parity / saturation 即可给 `recommend-ship`，不必跑满全池。

---

## 4. Prompt 优化与效率评测经验原则（2026-12 沉淀）

以下原则经 `script_exec` 7 模型 5 轮迭代（`v1`–`v5`）实证，适用于所有 KodaX 系统提示词与工具描述精简/优化：

1. **讲清因果机制，不堆砌细则与禁止句**
   - 现代 LLM 理解力已足够强：用一句话说清“为什么/后果”（例如 *Everything you `return` or emit with `text()` stays in conversation context; return only what the next step needs*）远胜于 50 词的 `When X... do not Y... except Z...`。
   - **反例警示**：`v2`/`v4` 加入枚举（docs/logs/JSON）与例外条款（reviewing/editing）后，弱模型出现多轮 `glob` 犹豫，强推理模型（`mmx/m4`）反而对例外条款过度推演导致 `>=10k` 倾倒回退 `1→5`；改为纯因果单句 `v5` 后 7/7 模型全线正向且强模型显著胜负 `6:0`。
2. **最小改动面，勿扰动邻近路由与能力锚点**
   - 改单个工具描述时尽量不动 `script.mode-guidance.cells` 等系统路由段（`v3` 改动路由段直接诱发 35B 模型 3 次跳过 `script_exec`）；不动相邻工作正常的机制句（`v4` 改写 `store()` 标题行导致全量 7 模型 `store()` 触发率从 `15→7` 腰斩）。
   - 替换已有有效锚句前先确认是否会丢失通用约束。
3. **效率/精简改动必须“Lift + Guardrail + 次生机制”三线并测**
   - **Lift（收益用例）**：优先从真实 `~/.kodax/sessions` JSONL 抽样真实反模式（大 JSON、长日志、多文档倾倒），测减噪/提效幅度。
   - **Guardrail（护栏用例）**：代码审查找隐蔽 bug、定向编辑前读完整函数等——验证精简后**不丢精确原文、不漏关键事实、不降智**。
   - **次生机制观测**：同步追踪 `store()` 复用率、`text()` 误用率、多余探查轮次（如已知精确路径却先 `glob`）与协议合规率，防止“表面变短、暗地掉能力”。
4. **有损历史策略（剪枝/过滤器）遵守 ADR-050**
   - 涉及有损上下文修改时不能只看单轮，必须报告全任务 input/output token（cache read/write 分列）、轮次、重读恢复次数与最终质量；未证净收益前不得默认开启。

---

## 5. 硬性工程约束与反模式清单

### 5.1 生产字节对齐与真实夹具
- **工具定义真实下发**：通过 `OneShotInput.tools` 传生产 `KodaXToolDefinition` 完整字节（`buildScriptModelDescription` / `getToolDefinition`），禁止用简写 stub；A/B 只动被测文案，`input_schema` 保持字节一致。
- **提示词真源**：生产文案位于 `packages/coding/src/prompts/text/**/*.md`（编译到 `static-text.json`），修改后必须运行 `npm run prompts:text` 并通过 `npm run prompts:text:check`。
- **交互章节完整**：测某提示词段落 X 时必须带上与其交互的相邻段落与运行上下文信封（如 `=== Managed Run Context ===`、`buildWorkerStableInstructions`）；测依赖仓库智能/路由的改动须用真实 managed Runtime capture（参考 `tests/managed-first-turn.capture.ts`）。
- **Mock Leaf 必须忠实行为**：沙箱 mock 的 `glob` 须返回匹配的虚拟路径、`grep` 须支持 `output_mode: 'count' | 'files_with_matches' | 'content'`、`read` 须支持 `offset`/`limit`，避免 mock 缺陷制造假回归。

### 5.2 盲审、评分与落盘（强制）
- **盲化配对**：由 `pack` 输出 `raw.blind.json`（随机 X/Y 顺序）与独立 `raw.mapping.json`；**主会话必须先完成盲评并写入 `review.json`（含 `inputHash`、逐 pair verdict、理由、揭盲映射），再揭盲统计**。
- **Raw 落盘在 OS tmpdir**：固定路径 `os.tmpdir() / kodax-eval-dumps / <eval-name> / <revision> /`，**严禁写入 repo 工作树**。
- **否定断言不用裸 regex**：模型常在思考/说明里写 `"I should not call X"` 触发假阴性；工具调用判定优先看结构化 `toolCalls`，且必须抽查原始输出，disagreement >10% 时降级机械 scorer。
- **Floor/Ceiling saturation 识别**：若 baseline 与 candidate 在多模型上同为 0/N 或 N/N，标记为该指标无区分度，由主会话看盲化原文判断，不误判为回退。
- **数据缺口透明单列**：timeout、协议错误、缺失 usage 必须单独列出；缺 usage 不得宣称 token 收益；`maxOutputTokens` 至少设 `8192`（4096 曾截断思考模型导致空 tool call）。
- **历史 DROP 复检**：跨 commit 或跨 minor 版本引用历史 eval-driven DROP 时，若相关 prompt substrate 已变，须先小样本 re-pilot。

### 5.3 并发与预算护栏（所有付费 eval 强制）
- **并发策略**：默认**每 provider 最多 1 个在途请求，不同 provider 自然并行**；`ark-coding` 例外允许最多 3 个不同 model lane 并行（同模型仍 1 并发）。`runWithProviderConcurrency` 自动执行此策略。
- **必冻预算**：每个 revision 在代码顶部冻结 `maxProviderCalls`、`maxOutputTokens`（≥8192）、`maxTotalTokens`、`timeoutMs`；`prepare` 阶段零网络校验两臂确有字节差异且不泄露盲映射。
- **账本与口径**：所有请求（含失败/重试/child）独立计数；cache read 已含在 input token 中不重复相加；字节估算与 API usage 不混比。

---

## 6. 现役模型池（2026-12）

别名真源为 `benchmark/harness/aliases.ts`，模型能力目录以 `packages/llm/src/providers/provider-capabilities.json` 为准。**所有新建 eval 必须显式传入现役别名，勿依赖历史 `DEFAULT_EVAL_ALIASES`**（该数组为兼容历史单测保留已退市的 `mmx/m3`；`zhipu/glm51`、`mmx/m27` 严禁进入新 eval，由 `eval-alias-policy.test.ts` 守卫）。

| 档位 | Target / Alias | Provider · Model | 说明 |
|---|---|---|---|
| **本地免费底线** | `local/qwen4-35b`（`createCustomProvider`） | `http://10.10.20.246:8078/v1` · `qwen4-35b-a3b` | 384k 上下文，`reasoning: off/low/high/xhigh`，Key 读 `HAIZHI_TOKENHUB_API_KEY`；Stage 0 免费快速迭代首选 |
| **弱/轻量档** | `zhipu/glm53flash` | `zhipu-coding` · `glm-5.3-flash` | Zhipu 轻量档 |
| **弱/轻量档** | `mmx/m31flash`（直连） | `minimax-coding` · `MiniMax-M3.1-Flash` | MiniMax 轻量档（易暴露 `text()` 滥用与大块切片） |
| **弱/轻量档** | `kimi` | `kimi-code` · `kimi-for-coding` | Moonshot Coding 档 |
| **弱/轻量档** | `ark/v4flash` | `ark-coding` · `deepseek-v4-flash` | DeepSeek floor（按 Ark 订阅可用性选用） |
| **强模型主力** | `zhipu/glm54` | `zhipu-coding` · `glm-5.4` | Zhipu 现役主力 |
| **强模型主力** | `mmx/m4` | `minimax-coding` · `MiniMax-M4` | MiniMax 现役主力（强推理，极易暴露过度诱导/例外条款回退） |
| **强模型主力** | `ds/flash` / `ark/v4pro` | `deepseek` · `deepseek-flash` / `ark-coding` · `deepseek-v4-pro` | DeepSeek 通道（按 key 与配额选用） |
| **强模型主力** | `kimi/k31pro` / `ark/k27` | `kimi-code` · `k3.1-pro` / `ark-coding` · `kimi-k2.7-code` | Moonshot 高端档 |

> `codex-cli` 适配器会忽略本地 system/tools，不得用于隔离 harness / prompt 收益。

---

## 7. 标准三段式工作流与实验前 Checklist

参考实现：[script-exec-output-shaping.eval.ts](script-exec-output-shaping.eval.ts)、[host-tool-description.eval.ts](host-tool-description.eval.ts)、[history-recall.eval.ts](history-recall.eval.ts)。

```bash
# 1. 零网络准备：冻结生产字节 fixture.json + SHA-256，校验 baseline ≠ candidate
node --import tsx benchmark/<name>.eval.ts prepare

# 2. 分阶段执行（断点续跑、provider 并发限流、预算止损）
node --import tsx benchmark/<name>.eval.ts run local/qwen4-35b 3
node --import tsx benchmark/<name>.eval.ts run zhipu/glm53flash,mmx/m31flash,kimi 2
node --import tsx benchmark/<name>.eval.ts run zhipu/glm54,mmx/m4,ds/flash 2

# 3. 盲化配对打包 → 主会话盲评并落盘 review.json → 揭盲汇总
node --import tsx benchmark/<name>.eval.ts pack
```

**实验前必填 Checklist**：
```text
[ ] 为何 Layer 1（读代码/单测）无法回答？本次落在 Layer 2 还是 Layer 3？
[ ] 输入是否 100% 对齐生产字节（真实 tool description / system prompt / 运行信封）？
[ ] 是否同时包含 Lift（收益）与 Guardrail（护栏）用例，且尽量源自真实 session log？
[ ] 机械观测指标（含次生机制如 store/text/协议错误）与主会话盲审价值 rubric 是否已冻结？
[ ] 模型漏斗计划（Stage 0 免费本地 → Stage 1 弱模型 → Stage 2 强模型）与硬预算（calls/tokens/timeout）？
[ ] Raw 与 review.json 是否落盘在 os.tmpdir()/kodax-eval-dumps/<name>/<rev>/（不入仓）？
```
