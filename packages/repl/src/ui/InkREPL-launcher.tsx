import { readClientSession, clientSessionRuntimeInfo } from "../session/client-session.js";
import React from "react";
import { applyClientSessionViewSettings, clientSessionSettings } from "./client-session-settings.js";
import { render } from "./tui.js";
import { setReducedMotion } from "./components/LoadingIndicator.js";
import {
  KodaXMessage,
  KodaXSessionUiHistoryItem,
  KODAX_DEFAULT_PROVIDER,
  KodaXTerminalError,
  resolveRepoIntelligenceRuntimeConfig,
  resolveProvider,
} from "@kodax-ai/coding";
import type { KodaXSessionArtifactLedgerEntry, KodaXSessionLineage } from "@kodax-ai/coding";
import { emitKodaXDiagnostic, bootstrapTeamMode, type TeamModeHandle } from "@kodax-ai/agent";
import { PermissionMode, normalizePermissionMode, replBashPathSignalCollector } from "../permission/index.js";
import { toReplRuntimeAutoModeSettings } from "../runtime-permission.js";
import { InteractiveContext, createInteractiveContext } from "../interactive/context.js";
import { CurrentConfig } from "../interactive/commands.js";
import { inspectWorkspaceRuntime, resolveSessionRuntimeInfo } from "../interactive/workspace-runtime.js";
import {
  resolveRuntimeEffortSelection,
  resolveRuntimeModelSelection,
  resolveRuntimeProviderSelection,
  resolveInitialEffortOverride,
} from "../common/utils.js";
import { loadAutoModeSettings } from "../common/permission-config.js";
import { bootstrapAutoMode, type AutoModeBootstrapResult } from "../interactive/auto-mode-bootstrap.js";
import { colorLevelFromEnv, configureTerminalTheme } from "./themes/index.js";
import chalk from "chalk";
import { MemorySessionStorage } from "./utils/session-storage.js";
import { normalizePersistedUiHistory } from "./utils/restore-history.js";
import { findMostRecentResumableSession } from "../session/resumable-session.js";
import {
  detectTerminalHostProfile,
  resolveEffectiveTuiRendererMode,
  resolveFullscreenPolicy,
} from "./utils/terminal-host-profile.js";
import { resolveInitialReasoningMode } from "./InkREPL-helpers.js";
import type { InkREPLOptions, InkREPLProps } from "./InkREPL-helpers.js";

/**
 * Check if raw mode is supported (required for Ink)
 */
export function isRawModeSupported(): boolean {
  return process.stdin.isTTY === true && typeof process.stdin.setRawMode === "function";
}

/**
 * Run Ink-based interactive mode
 */
export async function launchInkInteractiveMode(
  Component: React.ComponentType<InkREPLProps>,
  options: InkREPLOptions,
): Promise<void> {
  // Check if raw mode is supported
  if (!isRawModeSupported()) {
    throw new KodaXTerminalError(
      "Interactive mode requires a TTY with raw mode support.",
      [
        "kodax -p \"your task\"    # Run a single task",
        "kodax -c               # Continue last session",
        "kodax -r               # Resume session",
      ]
    );
  }

  const storage = options.storage ?? new MemorySessionStorage();
  const terminalHostProfile = detectTerminalHostProfile();
  const rendererMode = resolveEffectiveTuiRendererMode();
  const fullscreenPolicy = resolveFullscreenPolicy(terminalHostProfile, rendererMode);

  // Load config
  const { prepareRuntimeConfig } = await import("../common/utils.js");
  const { loadCompactionConfig } = await import("../common/compaction-config.js");
  const { resolveProvider } = await import("@kodax-ai/coding");

  const config = prepareRuntimeConfig();
  // A user setting only: no terminal or environment turns it on.
  setReducedMotion(config.reduceMotion === true);

  const initialProvider = resolveRuntimeProviderSelection({
    explicitProvider: options.provider,
    environmentProvider: process.env.KODAX_PROVIDER,
    configuredProvider: config.provider,
    defaultProvider: KODAX_DEFAULT_PROVIDER,
  });
  const initialModel = resolveRuntimeModelSelection({
    explicitProvider: options.provider,
    environmentProvider: process.env.KODAX_PROVIDER,
    explicitModel: options.model,
    configuredProvider: config.provider,
    configuredModel: config.model,
  });
  const initialReasoningMode = resolveInitialReasoningMode(options, config);
  const initialEffort = resolveRuntimeEffortSelection({
    explicitEffort: options.effort,
    environmentEffort: process.env.KODAX_EFFORT,
    configuredEffort: config.effort,
  });
  const initialEffortOverride = resolveInitialEffortOverride(
    options,
    config,
    process.env.KODAX_EFFORT,
  );
  const initialAgentMode = 'ama' as const;
  const initialThinking = initialReasoningMode !== 'off';
  // Load permission mode from config file (not from CLI options)
  // CLI is always YOLO mode; REPL uses config file for permission mode
  const initialPermissionMode: PermissionMode =
    normalizePermissionMode(config.permissionMode, 'accept-edits') ?? 'accept-edits';
  const repoIntelligenceRuntime = resolveRepoIntelligenceRuntimeConfig();
  // v0.7.27 FEATURE_086 — repo-intelligence trace is OFF by default in
  // the Ink REPL to match v0.7.20-era transcript density (tool calls
  // surface normally; auto-injection stages stay silent unless the user
  // opts in). Enable via `/repo-intel trace on` or persist
  // `repoIntelligenceTrace: true` in the config file. The
  // `KODAX_REPO_INTELLIGENCE_TRACE=1` env var and the CLI/ACP surfaces
  // retain their existing defaults.
  const repoIntelligenceTraceDefault = config.repoIntelligenceTrace === true;

  let currentConfig: CurrentConfig = {
    provider: initialProvider,
    model: initialModel,
    effort: initialEffort,
    effortOverride: initialEffortOverride,
    planModeEffort: config.planModeEffort,
    thinking: initialThinking,
    reasoningMode: initialReasoningMode,
    agentMode: initialAgentMode,
    workMode: options.workMode,
    toolMode: options.toolMode,
    permissionMode: initialPermissionMode,
    repoIntelligenceMode: repoIntelligenceRuntime.mode,
    repoIntelligenceTrace: repoIntelligenceTraceDefault,
  };

  // Handle session resume/load
  let sessionId = options.session?.id;
  let existingMessages: KodaXMessage[] = [];
  let existingUiHistory: KodaXSessionUiHistoryItem[] | undefined;
  let existingLineage: KodaXSessionLineage | undefined;
  let existingArtifactLedger: KodaXSessionArtifactLedgerEntry[] | undefined;
  let existingExtensionState: InteractiveContext['extensionState'];
  let existingExtensionRecords: InteractiveContext['extensionRecords'];
  let sessionTitle = "";
  const startupRuntime = await inspectWorkspaceRuntime({ cwd: process.cwd() });
  const gitRoot = startupRuntime.workspaceRoot ?? undefined;
  let activeRuntimeInfo: NonNullable<InteractiveContext["runtimeInfo"]> = startupRuntime;
  let activeGitRoot = gitRoot;

  // FEATURE_125 v0.7.41 — Bootstrap Team Mode (multi-instance auto
  // coordination). Mirrors the wiring in the legacy `runInteractiveMode`
  // path so Ink REPL users also get the per-instance state broadcast +
  // sibling-awareness system-prompt block. Returns null when
  // KODAX_DISABLE_MULTI_INSTANCE=1 is set; otherwise registers this
  // session under `<configHome>/instances/<pid>/`, reaps stale peer
  // directories from crashed sessions, and installs the writer in the
  // process-level singleton. Tools / runner-driven adapter consume the
  // singleton via `getActiveTeamModeWriter()`.
  const teamModeHandle: TeamModeHandle | null = bootstrapTeamMode({
    meta: {
      cwd: process.cwd(),
      startedAt: Date.now(),
    },
  });
  // Fire-and-forget cleanup on abnormal exit (Ctrl+C, SIGTERM, crash).
  // state-writer.shutdown clearInterval + fs.rmSync run synchronously
  // before the trailing `await Promise.resolve()`, so the instance dir
  // is removed before the handler returns even though the promise is
  // not awaited. The clean-exit path (after `waitUntilExit`) also calls
  // shutdown; both are idempotent.
  if (teamModeHandle) {
    const teamModeCleanup = (): void => {
      void teamModeHandle.shutdown();
    };
    process.on('exit', teamModeCleanup);
    process.on('SIGTERM', teamModeCleanup);
  }

  // FEATURE_087/088 (v0.7.28): bootstrap ConstructionRuntime + rehydrate
  // any previously-activated constructed tools BEFORE the Ink component
  // renders, so the first system prompt build sees the rehydrated tool
  // set. The bootstrap is idempotent (configureRuntime overrides; rehydrate
  // re-registers atomically).
  try {
    const { bootstrapConstructionRuntime } = await import('../common/construction-bootstrap.js');
    const construction = await bootstrapConstructionRuntime(gitRoot ?? process.cwd());
    const constructionSkipped = construction.failed + construction.tampered + construction.unapproved;
    if (construction.loaded > 0 || constructionSkipped > 0) {
      const failedSuffix = construction.failed > 0 ? `; ${construction.failed} failed` : '';
      const tamperedSuffix = construction.tampered > 0
        ? `; ${construction.tampered} skipped due to manifest contentHash mismatch — re-stage and re-activate to re-approve`
        : '';
      const unapprovedSuffix = construction.unapproved > 0
        ? `; ${construction.unapproved} not loaded because they were not approved on this machine — activate them again to approve`
        : '';
      emitKodaXDiagnostic({
        source: 'repl:construction',
        level: constructionSkipped > 0 ? 'warn' : 'info',
        message: `Rehydrated ${construction.loaded} active tool(s)${failedSuffix}${tamperedSuffix}${unapprovedSuffix}.`,
      });
    }
    // FEATURE_191 — surface markdown-defined agent count + per-file failures
    // so users with malformed `~/.kodax/agents/*.md` or `<repo>/.kodax/agents/*.md`
    // get actionable feedback at boot (otherwise admission rejection / missing
    // description is silently dropped).
    if (construction.markdownLoaded > 0 || construction.markdownFailures.length > 0) {
      emitKodaXDiagnostic({
        source: 'repl:agents',
        level: construction.markdownFailures.length > 0 ? 'warn' : 'info',
        message: `Loaded ${construction.markdownLoaded} markdown agent(s).`,
      });
      for (const failure of construction.markdownFailures) {
        emitKodaXDiagnostic({
          source: 'repl:agents',
          level: 'warn',
          message: `Skipped markdown agent ${failure.path}: ${failure.reason}`,
        });
      }
    }
  } catch (err) {
    // Bootstrap failure must not break the REPL; log and proceed without
    // construction support for this session.
    emitKodaXDiagnostic({
      source: 'repl:construction',
      level: 'warn',
      message: `Bootstrap failed: ${(err as Error).message}. Self-construction disabled this session.`,
    });
  }

  // Load compaction config before rendering so the <Static> banner has it immediately
  let compactionInfo:
    | {
        contextWindow: number;
        triggerPercent: number;
        triggerTokens?: number;
        enabled: boolean;
        reservedResponseTokens?: number;
        userOverrideContextWindow?: number;
      }
    | undefined;
  try {
    const compConfig = await loadCompactionConfig(gitRoot);
    const providerInstance = resolveProvider(initialProvider);
    const effectiveContextWindow = compConfig.contextWindow
      ?? providerInstance.getContextWindow?.()
      ?? 200000;

    compactionInfo = {
      contextWindow: effectiveContextWindow,
      triggerPercent: compConfig.triggerPercent,
      triggerTokens: compConfig.triggerTokens,
      enabled: compConfig.enabled,
      reservedResponseTokens: providerInstance.getEffectiveMaxOutputTokens?.(initialModel),
      // Track the raw user override separately so the React layer can
      // honour it across `/model` swaps (per-model resolution must NOT
      // override an explicit `compaction.contextWindow` setting).
      userOverrideContextWindow: compConfig.contextWindow,
    };
  } catch {
    // Silently ignore configuration loading errors for banner
  }

  let startupSessionNotice: string | undefined;
  if (options.sessionCommands?.read) {
    sessionId = options.session?.id ?? ((options.session?.resume || options.session?.autoResume)
      ? (await options.sessionCommands.list!({ projectRoot: gitRoot ?? process.cwd(), scope: 'user', limit: Number.MAX_SAFE_INTEGER })).find(item => item.msgCount > 0)?.id
      : undefined);
    if (sessionId) {
      const loaded = await readClientSession(options.sessionCommands, sessionId);
      sessionTitle = loaded.session.title;
      activeRuntimeInfo = clientSessionRuntimeInfo(loaded.session);
      activeGitRoot = loaded.session.workspaceRoot ?? loaded.session.gitRoot;
      currentConfig = applyClientSessionViewSettings(currentConfig, { settings: loaded.settings });
      options = { ...options, session: { ...options.session, id: sessionId, tag: loaded.session.tag } };
    }
  } else {
    // -r <id>: Load specific session
    if (options.session?.id) {
      const loaded = await storage.load(options.session.id);
      if (loaded) {
        existingMessages = loaded.messages;
        existingUiHistory = normalizePersistedUiHistory(loaded.uiHistory);
        existingLineage = loaded.lineage;
        existingArtifactLedger = loaded.artifactLedger;
        existingExtensionState = loaded.extensionState;
        existingExtensionRecords = loaded.extensionRecords;
        sessionTitle = loaded.title;
        sessionId = options.session.id;
        activeRuntimeInfo = resolveSessionRuntimeInfo(loaded) ?? startupRuntime;
        activeGitRoot = activeRuntimeInfo.workspaceRoot ?? undefined;
        // FEATURE_226: carry the resumed session's tag into options so the
        // live currentOptionsRef reflects it (save side reads it back).
        options = { ...options, session: { ...(options.session ?? {}), id: sessionId, tag: loaded.tag } };
        startupSessionNotice = `[Session loaded: ${sessionId}]`;
      }
    }
    // -c or autoResume: Load most recent non-empty session
    else if (options.session?.resume || options.session?.autoResume) {
      const recentSession = options.sessionCommands?.list
        ? (await options.sessionCommands.list({ projectRoot: gitRoot ?? process.cwd(), scope: 'user', limit: Number.MAX_SAFE_INTEGER })).find(item => item.msgCount > 0)
        : await findMostRecentResumableSession(storage, gitRoot);
      if (recentSession) {
        const loaded = await storage.load(recentSession.id);
        if (loaded) {
          existingMessages = loaded.messages;
          existingUiHistory = normalizePersistedUiHistory(loaded.uiHistory);
          existingLineage = loaded.lineage;
          existingArtifactLedger = loaded.artifactLedger;
          existingExtensionState = loaded.extensionState;
          existingExtensionRecords = loaded.extensionRecords;
          sessionTitle = loaded.title;
          sessionId = recentSession.id;
          activeRuntimeInfo = resolveSessionRuntimeInfo(loaded) ?? startupRuntime;
          activeGitRoot = activeRuntimeInfo.workspaceRoot ?? undefined;
          // FEATURE_226: carry the resumed session's tag into options.
          options = {
            ...options,
            session: { ...(options.session ?? {}), id: sessionId, tag: loaded.tag },
          };
          startupSessionNotice = `[Continuing session: ${recentSession.id}]`;
        }
      }
    }

  }
  // Create context with loaded session
  const context = await createInteractiveContext({
    sessionId,
    gitRoot: activeGitRoot,
    runtimeInfo: activeRuntimeInfo,
    existingMessages,
    existingUiHistory,
    existingLineage,
    existingArtifactLedger,
    existingExtensionState,
    existingExtensionRecords,
  });
  context.title = sessionTitle;
  // The first view and input both require a Session already owned by the Host,
  // which names it.
  if (sessionId === undefined && options.sessionCommands) {
    context.sessionId = await options.sessionCommands.create({
      title: context.title,
      gitRoot: context.gitRoot,
      projectPath: context.runtimeInfo?.executionCwd ?? context.gitRoot ?? process.cwd(),
      surface: 'repl',
    });
  }
  if (options.sessionCommands?.read) {
    if (options.initialClientSettings && Object.keys(options.initialClientSettings).length) {
      await options.clientPlane?.updateSettings?.(context.sessionId, options.initialClientSettings);
    }
    currentConfig = applyClientSessionViewSettings(currentConfig, { settings: await options.sessionCommands.getSettings!(context.sessionId) });
  } else await options.clientPlane?.updateSettings?.(context.sessionId, clientSessionSettings(currentConfig, options.maxIter));
  options = {
    ...options,
    context: {
      ...options.context,
      gitRoot: context.gitRoot ?? undefined,
      executionCwd: context.runtimeInfo?.executionCwd ?? context.gitRoot ?? process.cwd(),
    },
  };

  // v0.7.43 (FEATURE_173 Part B follow-up) — publish the resolved
  // sessionId to the FEATURE_125 heartbeat so `listRunningSessions()`
  // can correlate a running instance with its `.jsonl` file.
  teamModeHandle?.writer.update({ sessionId: context.sessionId });

  // FEATURE_092 phase 2b.7b: bootstrap the auto-mode guardrail factory before
  // render so the Ink component receives a ready-to-use accessor. The
  // classifier reads project AGENTS.md fresh via `loadAgentsFiles`
  // (mtime-cached) on every classify, so no agents-files ref bridge is needed
  // (FEATURE_092 follow-up — AGENTS.md staleness fix).
  // FEATURE_092 v0.7.34 hotfix-3: ref-bridge for live currentConfig.
  //
  // The React component at the bottom of this file owns the live
  // `currentConfig` (a `useState<CurrentConfig>` populated by
  // `setCurrentConfig` on every `/model` / `/provider` / `/mode` swap). The
  // bootstrap callbacks below run OUTSIDE the component (they're closures in
  // `runReplApp` scope), so they cannot read React state directly. The ref
  // here is the bridge: the component calls `setCurrentConfigRef` (passed as
  // a prop) inside a `useEffect` that fires on every state change, keeping
  // `inkCurrentConfigRef.current` in sync with the live value. The bootstrap
  // closures read `inkCurrentConfigRef.current.provider` etc. so they
  // observe the latest values whenever the classifier runs.
  //
  const inkCurrentConfigRef: { current: CurrentConfig } = { current: currentConfig };
  const autoModeSettings = loadAutoModeSettings();
  const autoModeBootstrap: AutoModeBootstrapResult = await bootstrapAutoMode({
    projectRoot: gitRoot ?? process.cwd(),
    executionCwd: activeRuntimeInfo.executionCwd ?? gitRoot ?? process.cwd(),
    getCurrentProviderName: () => inkCurrentConfigRef.current.provider,
    getCurrentModel: () => inkCurrentConfigRef.current.model,
    getCurrentPermissionMode: () => inkCurrentConfigRef.current.permissionMode,
    autoModeSettings,
    log: (level, msg) => {
      emitKodaXDiagnostic({
        source: 'repl:auto-mode',
        level: level === 'warn' ? 'warn' : 'info',
        message: msg,
      });
    },
    // FEATURE_158: inject the REPL-specific path signal collector. Shared path
    // utilities are coding-owned; this collector adds REPL protected paths.
    extraCollectors: [replBashPathSignalCollector],
  });

  // This ensures it's visible in the alternate buffer

  try {
    const stdout = process.stdout;
    const stdin = process.stdin;
    // FEATURE_134 v0.7.40 follow-up — DEC 2004 bracketed paste mode is
    // owned by `KeypressContext.tsx` (which writes `\x1b[?2004h` via
    // Ink's managed stdout in a useEffect AFTER Ink's first render, and
    // writes `\x1b[?2004l` on unmount). The previous FEATURE_134 v1 also
    // wrote the enable sequence HERE (before `render()`), which on
    // Windows ConPTY corrupted Ink's startup: ConPTY consumed the
    // pre-render escape as pending-output state, causing Ink's diff
    // renderer to write into a buffer that was only flushed on
    // significant state changes (task completion). User-visible symptom:
    // transcript middle section blank during agent run, all updates
    // "popping in" at task end. Removed the redundant pre-render write;
    // `KeypressContext.tsx:134` is the single source of truth for
    // bracketed paste lifecycle. The 4 explicit paste sources
    // (Source 2 `@<path>`, Source 3 macOS Cmd+V, Source 4 Win Alt+V,
    // Source 5 macOS/Linux Ctrl+V) are unchanged; Source 1 (bracketed
    // paste) still flows through `KeypressParser.flushPasteAccumulator`.
    // Render Ink app
    // Issue 058/060: Ink 6.x options to reduce flickering
    let exitMessageRequested = false;
    // chalk ignores NO_COLOR, so the theme takes colour away itself (keeping bold and inverse).
    configureTerminalTheme({ level: colorLevelFromEnv(process.env, chalk.level) });
    options.onBeforeRender?.();
    if (startupSessionNotice) process.stdout.write(`${chalk.green(startupSessionNotice)}\n`);
    const { waitUntilExit, cleanup } = render(
      <Component
        options={options}
        config={currentConfig}
        context={context}
        startupRuntimeInfo={startupRuntime}
        storage={storage}
        autoModeSettings={toReplRuntimeAutoModeSettings(autoModeSettings)}
        compactionInfo={compactionInfo}
        rendererMode={rendererMode}
        fullscreenPolicy={fullscreenPolicy}
        autoModeBootstrap={autoModeBootstrap}
        setCurrentConfigRef={(cfg) => {
          inkCurrentConfigRef.current = cfg;
        }}
        teamModeHandle={teamModeHandle}
        onExit={() => {
          exitMessageRequested = true;
        }}
      />,
      {
        stdout,
        stdin,
        exitOnCtrlC: false,
        patchConsole: false,
        // FEATURE_057 Track F Phase 6 (v0.7.30): cell-level diff renderer
        // is the sole render path. The legacy `log-update.js` factory and
        // its `incrementalRendering` toggle are gone.
        maxFps: 30,          // Ink 6.3.0+: Limit frame rate to reduce flickering
        shellMode: fullscreenPolicy.enabled ? fullscreenPolicy.promptShell : "main-screen",
      }
    );

    // Wait for exit
    await waitUntilExit();
    cleanup();
    // FEATURE_125 v0.7.41 — release the instance directory + clear the
    // process-level singleton so the next session's discovery scan does
    // not have to reap us as a stale peer. state-writer.shutdown does
    // its work synchronously (clearInterval + fs.rmSync) before the
    // trailing `await Promise.resolve()`, so the directory is gone by
    // the time the handler returns even though the promise is unawaited.
    void teamModeHandle?.shutdown();
    // FEATURE_134 v0.7.40 follow-up — DEC 2004 disable on clean exit is
    // now handled by `KeypressContext.tsx` useEffect cleanup (matching
    // pair to its enable write at line 134). The previous explicit
    // `disableBracketedPasteMode()` here was the matching pair to the
    // pre-render enable that's now removed.
    if (stdin.isTTY === true && typeof stdin.setRawMode === "function" && stdin.isRaw) {
      stdin.setRawMode(false);
    }
    stdin.pause?.();
    stdin.unref?.();
    if (exitMessageRequested) {
      console.log(chalk.dim("\n[Exiting KodaX...]"));
    }
    const shouldHardExitOnClose = options.hardExitOnClose ?? (process.env.VITEST !== "true");
    if (exitMessageRequested && shouldHardExitOnClose) {
      const exitCode = process.exitCode ?? 0;
      let exitScheduled = false;
      const requestProcessExit = () => {
        if (exitScheduled) {
          return;
        }
        exitScheduled = true;
        process.exit(exitCode);
      };

      const exitTimer = setTimeout(requestProcessExit, 0);
      exitTimer.unref?.();
      stdout.write("", requestProcessExit);
      return;
    }
  } catch (error) {
    // If Ink fails due to raw mode, throw terminal error
    if (error instanceof Error && error.message.includes("Raw mode")) {
      throw new KodaXTerminalError(
        "Interactive mode failed to start.",
        [
          "kodax -p \"your task\"    # Run a single task",
          "kodax -c               # Continue last session",
        ]
      );
    } else {
      throw error;
    }
  }
}
