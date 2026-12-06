---
name: visual-craft
description: 创建新界面、网页、幻灯片、文档、海报、图表或用户明确要求提升视觉质感时使用；仅修局部布局 bug、严格还原既有设计稿或纯客观验收时不使用。
user-invocable: true
argument-hint: "[visual deliverable]"
---

# Visual craft

Elevate visual quality when creating new visual deliverables (web UI, dashboards,
slides, reports, posters, charts, SVG) or when the user explicitly requests
visual polish.

**Scope guard**: Do not use this skill on narrow bugfixes, strict design-fidelity
reproductions, or objective-only reviews. Never redesign palette, borders or
layout the user asked to preserve.

## Defaults, not bans

Any explicit user brief, brand guideline or existing project design system
overrides these defaults. Apply this craft baseline whenever aesthetic direction
is open.

## Surface ladder & restraint

Build visual depth by stepping only as far up the **Surface Ladder** as needed:
**whitespace → subtle `1px` low-opacity hairline (`~6–10%` alpha) → gentle surface
tone step → single container**.

Avoid common AI visual clichés unless explicitly requested:
- **No card-inside-card (`box-in-box`) nesting** or monotonous equal-weight KPI
  card grids when aligned flat rows or hairline-divided columns read cleaner.
- **No thick colored side-stripes** (`3–4px` left accent bars on cards/rows) —
  indicate state with a small semantic dot (`6px`) plus crisp text or a subtle
  low-saturation badge.
- **No purple/blue/cyan gradient clichés**, glowing drop shadows, blurred backdrop
  blobs, or high-saturation fills flooding >10% of the canvas. Keep neutral ground
  dominant (~90%+) and reserve accent color for true semantic signals (active
  incidents, primary actions, focal series).
- **No decorative noise**: avoid uppercase wide-tracked eyebrow tags, `KPI-01` /
  `01/02/03` numbering costumes, monospace on ordinary navigation/buttons, and
  emoji as UI icons.

## Composition & typography

- **3-second focal point**: establish one unmistakable primary focus above the
  fold so the purpose and dominant signal read immediately.
- **Distinct visual weight**: separate urgent alerts and primary actions clearly
  from routine metrics — never flatten alerts and background stats into identical
  boxes and uniform contrast.
- **Crisp typography & rhythm**: prefer restrained heading weights (`500–600`)
  over heavy `800–900` blocks, use tabular figures (`tabular-nums`) for aligned
  numbers, maintain a consistent spacing scale, and keep comfortable breathing
  room across both desktop and narrow viewports.
- **Clean data graphics**: use crisp `1.5–2px` lines, faint reference gridlines,
  and direct labels over cluttered legend boxes.

## De-anchoring critique & bounded polish

- **De-anchoring order**: inspect overall composition, focal hierarchy, whitespace
  and restraint **before** checking mechanical lint or static errors — fixing
  mechanical errors first anchors judgment and hides generic template layouts.
- **Independent fresh view**: on substantial visual creations where collaboration
  is available, optionally pass rendered screenshots + brief (without authoring
  history) to a fresh read-only child (`read_only: true`, `model_hint: "deep"`)
  to break author bias.
- **Bounded polish & handoff**: cap aesthetic polish at **at most 2 iterations**
  after the initial render, then verify the actual rendered output with
  `visual-review` before delivering. Stop and report once verified.
