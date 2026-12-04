# FEATURE_325 (v0.7.100) Test Guide — Rolling Image Retention

## Scope
- `KodaXImageRetention` (`slot`, `keepLatest`, optional `evictAt`, optional `label`) and `observationId` on `KodaXToolResultImageItem` (`@kodax-ai/llm`).
- Pure immutable pre-request folding `foldRollingSlotImages` (`@kodax-ai/agent`): hysteresis default (`Math.max(keepLatest * 2, keepLatest + 2)`), strict sliding window (`evictAt: keepLatest`), multi-slot isolation, unslotted preservation, deterministic placeholder text, and `nativeHistory` stripping from `earliestModifiedIndex` onward.
- Pre-request wiring across `packages/agent/src/primitives/runner.ts`, `packages/coding/src/agent-runtime/run-substrate.ts`, `packages/coding/src/task-engine/_internal/managed-task/llm-adapter.ts`, and `packages/coding/src/task-engine/_internal/managed-task/compaction.ts`.
- Host `.media` auto-pinning (`admitSlottedToolResultImages`) in both `executeScopedTool` and `wrapCodingToolAsRunnable`, stamping `observationId` and skipping duplicate pinning for already-owned `.media` paths.

## Automated Verification Commands

```powershell
npx vitest run `
  packages/agent/src/runtime-middleware/rolling-image-retention.test.ts `
  packages/coding/src/agent-runtime/rolling-image-retention.test.ts `
  src/kodax-host.rolling-images.test.ts
```

## Checklist
1. **Hysteresis vs strict window**: Verify frames `<= evictAt` return the original array reference untouched; once count exceeds `evictAt`, oldest frames fold back to `keepLatest`; `evictAt: keepLatest` folds strictly on every step.
2. **Isolation & immutability**: Verify multiple slots (`desktop:screen`, `browser:tab-1`) fold independently, unslotted images and plain text are untouched, and canonical `messages` are never mutated.
3. **Host `.media` auto-pinning & `visual_inspect`**: Verify external temp PNG paths returned by `api.registerTool` are auto-pinned into `.media`, survive temp file deletion, do not duplicate-pin already-owned `.media` files, and remain inspectable via `visual_inspect(observationId)`.
4. **Build & bundle gate**: Verify `npm run build` passes with zero errors and no new dependencies.
