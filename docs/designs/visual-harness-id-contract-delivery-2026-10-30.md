# 观察ID小切片：集成交付记录

2026-10-30。用户授权完成稳定基线上的集成检查、构建和本片提交。本记录只覆盖真实ID操作合同、公共read→history→inspect回归及必要构建维护。**P7行为价值保持mixed；本轮模型评估调用0。**

## 交付基线与范围

最初工作区HEAD为 `4c0cf681a`，包含Claude尚未提交的Managed Run Context改动。验证期间这些改动已提交为 `011b28d18`，随后R16/R17记录提交为 `800d36870`、`676e6257b`。最终候选以 `676e6257b` 加本片白名单文件为准；没有替Claude暂存、提交或重写其文件。

本片源码/测试范围为：

- `packages/agent/src/media/visual-tools.ts`及相邻测试；
- `packages/coding/src/tools/visual.ts`；
- `src/sdk-runtime.visual-sources.test.ts`；
- `scripts/build-bundle.mjs`的既有CLI字节限额及审计说明。

随片归档[操作合同验收](https://github.com/icetomoyo/KodaX/blob/20386c99cd2e1704f70c95a50fa2cb00661d3756/docs/designs/visual-harness-id-contract-closure-2026-10-30.md)、[合同成本差量](https://github.com/icetomoyo/KodaX/blob/20386c99cd2e1704f70c95a50fa2cb00661d3756/docs/designs/visual-harness-id-contract-costs-2026-10-30.json)、[首轮模型字段统一计数](https://github.com/icetomoyo/KodaX/blob/20386c99cd2e1704f70c95a50fa2cb00661d3756/docs/designs/visual-harness-first-turn-current-costs-2026-10-30.json)及本记录。其余本地实验脚本、设计草稿和原失败原样保留，不顺带纳入提交。没有新视觉方法、router、宿主、视频API或模型路由。

## 隔离与环境修正

构建在独立快照中进行。本地workspace依赖指向快照包，可被prepack修改的ASRT依赖私有复制；没有改写共享工作区的dist或依赖。子进程移除模型凭据和在线评估开关。原始日志保存在OS Temp `kodax-visual-id-delivery-yegpfq2f`。

第一次完整测试快照位于系统Temp，`test:full`在fast tier以6失败、3,087通过、51跳过停止，后续tier未运行。保留该原始结果，不能称全部通过。

定位发现该环境不满足测试前提：Plan策略本来允许系统Temp写入，而5个测试用process.cwd()作为应禁止写入的项目路径；另1项因gitlink形式的私有`docs/features`内容未复制而失败。源码没有为这些结果改动。

修正后的验证目录位于非系统Temp的独立checkout，本地已有的109份私有功能设计文件按原内容复制，没有联网拉取，也没有设置GITHUB_ACTIONS跳过。4个原失败文件26项全部通过后，另从头启动完整默认测试套件。单文件复验不替代该完整结果。

## 构建RED→GREEN与字节归因

原CLI上限为5 MiB＋32 KiB，即5,275,648字节。完整构建首次在此处失败；TypeScript包及Windows原生编译已经通过。

| 同一依赖/构建链上的对照 | CLI字节 |
| --- | ---: |
| `4c0cf681a`代码＋ID合同 | 5,275,571 |
| 已合入Managed Run Context＋ID合同 | 5,279,845 |
| 同一集成代码，撤销ID合同 | 5,279,536 |

受控对照只在隔离快照里恢复既有代码/合同，完成后逐项恢复；没有修改共享源码。Managed Run Context的具体已合入代码增加4,274字节，本片ID合同增加309字节。故不能把首次构建失败全归因于本片，也不能忽略它。

在记录对照后，将既有CLI额度校准为5 MiB＋40 KiB，即5,283,840字节，覆盖实测产物，余量3,995字节。**不是模型token额度调整**，不改变提示词或工具装配。依赖、输入、single-provider模块及其他入口的大小守卫均保留。

校准后完整`npm run build`通过，含包编译、Windows原生组件、CLI/SDK bundle和独立声明生成。Windows x64实测bootstrap仍为4,042字节；CLI为5,279,845字节。

## 验证结果

| 检查 | 结果 |
| --- | --- |
| 本片TDD与公共视觉回归 | 前一片2文件45项通过，见操作合同验收 |
| 修正环境后的原失败文件 | 4文件26项通过，仅用于确认环境原因 |
| 完整默认测试套件 | `npm test -- --reporter=dot`退出0；1,303文件通过、7文件跳过；18,153项通过、0失败、98跳过、19 todo，共18,270项；耗时1,132.62秒 |
| src/tests类型检查 | 通过 |
| 完整构建 | 通过；最初体积失败及对照保留 |
| 打包后图片、codec、Skill与credential入口 | 20项通过 |
| `npm pack --dry-run --json` | 通过，1,086文件；CLI、media/runtime SDK及声明、Windows原生manifest均在包中 |

包预检估算tarball为10,737,442字节、解包32,069,022字节；没有发布或安装到用户环境。私有功能设计、research和隔离验证目录不在包清单中。没有单独lint命令；本片执行`git diff --check`并保留类型检查。

完整套件使用仓库默认离线测试集合，排除显式在线provider integration；跳过和todo保持原状态，不计为通过。提交前比对当前工作区与验证checkout的3,128个受版本控制的非文档文件，包含根目录构建/测试配置；文本换行归一后无差异。文档与未跟踪实验草稿不在该源码比对中。

本轮构建/测试没有测模型智能，也不改变既有视频实际token：B0为263,832、原V为525,756、指导版为325,979。首轮同口径估算仍见统一计数记录；本片合同固定增量约120估算token，不是API用量。

## 双轴与提交边界

### Standards

源码五文件及最终交付记录独立补审：**0项发现**。体积限额有具体已合入代码和构建对照依据，其他启动守卫保留；已核对完整测试数字、3,128文件比对及四份记录的空白检查。跳过/todo未计为通过，原6项失败仍保留。

### Spec

本片合同、测试、必要构建维护及最终记录独立补审：**0项发现**。范围符合C1及集成交付授权，未扩融合能力或改动Claude源码；最终完整测试数字、打包证据、源码比对和九文件白名单与raw一致，未把26项复验当成全量通过。没有新增付费调用或模型行为收益声明。

提交使用明确白名单，不使用git add全仓，不纳入Claude的其他工作。提交前再次比对已验证源码；如果源码变化，先核对受影响路径。原始失败与后续完整结果分别保存，不能用最终摘要覆盖原日志。
