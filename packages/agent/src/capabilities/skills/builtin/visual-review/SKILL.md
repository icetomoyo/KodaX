---
name: visual-review
description: 创建、修改或审查视觉结果时使用；包括检查网页/应用界面的布局与可读性、图像/图表、文档/幻灯片/表格、终端/Canvas/3D，以及视频/GIF/动画的字幕、转场和播放效果。用户要求截图、渲染或逐帧证据时也适用。提供通用视觉取证方法；artifact_* 工具参数由 artifact-review 补充。无视觉验收要求的代码、计算或文字任务不使用。
user-invocable: true
argument-hint: "[artifact, surface, or requested visual result]"
compatibility: Uses the current session's image input and available rendering, capture or frame extraction tools. Missing capabilities are reported explicitly.
---

# Visual review

Use one workflow for creation, modification, and review; scope follows user
requirements, not file type or diff size. Respect review-only requests: report
findings without modifying the subject.

## Obtain evidence

Discover available session tools and format skills before choosing a capture
method. Stay within existing permission, sandbox, working-directory, tool and
provider boundaries. Use managed runtime preparation only when covered by normal
Host permissions; if denied or unavailable, mark affected scope **unverified**
and continue useful checks. Separate authorization is required to install outside
software; never expand access or call an external model to fake a pass.

- **Static** (images, icons, posters, diagrams, charts): inspect the rendered
  image (render SVG/drawing code to pixels), using detail crops and intended
  backgrounds for transparency; compare references when fidelity is requested.
- **Paginated** (documents, slides, PDFs, reports, spreadsheets): render actual
  deliverable pages; track page/slide/sheet, font and page size; check pagination,
  overflow, clipping and legibility. Text extraction never replaces rendered pages.
- **Interactive** (web, desktop, mobile, terminal, canvas, 3D): capture the
  running result at requested viewports, states or cameras, including relevant
  interactions, loading/error states and responsive sizes; pair screenshots with
  DOM/accessibility/event state where useful.
- **Temporal** (video, GIF, animation, transitions): decode/capture final output
  with timestamps/frame numbers covering start/end states, transitions and captions
  (consecutive frames where continuity matters). A GIF read may expose only frame 1;
  sparse thumbnails never prove a full clip.

Deliver actual image content via the image-reading tool; a file path, preview,
exit code or tool receipt never proves inspection. If capture or image input is
unavailable, mark affected requirements **unverified** with the reason.

## Check 0: Capture sanity gate

Before judging details, verify the capture itself is trustworthy: non-blank, not
stuck at `opacity: 0` or loading placeholders, fonts/styles/assets loaded (no
broken images or silent fallback), and covering the intended full viewport, page,
state or frame range. If Check 0 fails, fix rendering/capture first and re-capture.

## Inspect concrete pixel facts (`0 error ≠ ship`)

Clean builds, lints or scripts (`0 error ≠ ship`) never equal visual pass. Check
actual pixels against the brief: missing/wrong content, illegible or low-contrast
text (especially small labels or dark surfaces), clipping/cropping/distortion,
overlaps, overflow and requested fidelity.

- **Name concrete facts**: cite the exact page, viewport, region, element, state,
  camera or timestamp and state the observed pixel/layout fact for each finding.
  Never pass with vague claims like "looks good", "looks clean", or "normal".
- **Stay strictly objective**: Do not invent pixels, constraints or aesthetic preferences.
  Preserve existing palette, borders, and layout on bugfix or fidelity tasks.
- **Supplement non-visual checks**: verify chart values and formulas separately,
  and use functional or audio/timing checks for behavior and sound.

## Bounded repair loop (max 2–3 passes)

Run `Capture → Check 0 → Inspect → Fix → Re-capture → Verify`, capped at **at most
2–3 passes**:

1. After each fix, capture fresh evidence for the affected scope (old screenshots
   never certify changed results) and verify each defect resolved without regressions.
2. Use Rolling Image Retention: reuse `observationId` from accepted captures with
   `visual_history`, `visual_inspect` (crops or before/after comparison), and
   `visual_read_pixels` when available instead of redundant ad-hoc screenshots.
3. **Stop immediately once required defects are resolved and verified**, then
   deliver your report — do not keep looping on passing captures.
4. If defects remain after 3 passes, stop blind edits and report residual issues,
   evidence and options honestly.

Self-review in single-agent mode. When an independent view helps and collaboration
is allowed, capture evidence first and spawn an ordinary read-only child with fresh
history, passing the brief, artifact identity, evidence references and scope; the
main agent owns repairs and delivery. Never re-spawn reviewers without new evidence.

## Report honestly

Report checked requirements, artifact/version, evidence references, inspected
pages/regions/states/viewports/time ranges, concrete findings and unverified scope.
Distinguish **passed**, **issues** and **unverified** per requirement and state
sampling limits. Missing evidence never means passed; lifecycle completion is not
a quality verdict.
