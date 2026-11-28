# Issue 451: the AMA work-budget dialog

Fixed after `v0.7.97-rc.5`, unreleased. Automated tests drive a tool-dense
Run to turn 450 with a stubbed provider. Run these steps with a real model
before release.

## Contract

- The AMA work budget counts model turns of the Run and its sub-agents. Tool
  calls do not count.
- The dialog appears at 450 of 500 turns and offers 500 more.
- The Chinese dialog reads "本次 AMA 运行已用 450/500 轮（含子代理），是否再追加
  500 轮？". It has no English text and no "第 0/8 轮".
- Stop ends the Run and keeps what it produced.
- After approval, a Run continues past turn 500.
- Without `askUser`, the budget extends without a dialog.

## Setup

- A KodaX build that contains the fix.
- A cheap model, for example `glm-5.3-flash`, in AMA mode.
- A scratch project with a few hundred small files.

## Cases

### 1. Tool-heavy Run does not ask early

1. Ask in Chinese: "逐个读取项目里的每个文件，并为每个文件写一句总结。"
2. Let it run for more than 60 turns. Several tool calls per turn are fine.
3. Expected: no budget dialog before turn 450.

### 2. Dialog wording and Stop

1. Continue case 1 until the dialog appears, or lower the threshold in a dev
   build.
2. Expected: the dialog uses the Chinese wording above, with "继续 (+500 轮)"
   and "停止".
3. Choose 停止.
4. Expected: the Run ends promptly and the session stays usable.

### 3. Approval continues past turn 500

1. Repeat case 2, but choose 继续.
2. Expected: the Run continues past turn 500 without a fuse failure, and the
   managed status reports `globalWorkBudget` 1000.

### 4. Host status matches the dialog

1. In KodaX Space, watch the budget display during case 1.
2. Expected: it shows `budgetUsage/globalWorkBudget`, and the number matches
   the dialog when it appears.

### 5. Headless Run

1. Run a long AMA task from an SDK host that does not provide `askUser`.
2. Expected: no prompt, and sub-agents are not refused with "budget
   exhausted" after many turns.
