import type { Command } from '../../commands/types.js';
import chalk from 'chalk';
import { InteractiveContext } from '../context.js';
import { applyPostCompactAttachments, CODING_SUMMARY_PROMPT, CODING_UPDATE_SUMMARY_PROMPT, estimateTokens, resolveProvider, runInSessionScope } from '@kodax-ai/coding';
import { applySessionCompaction, compact, type CompactionConfig, createSessionLineage, getSessionMessagesFromLineage } from '@kodax-ai/agent';
import { loadCompactionConfig } from '../../common/compaction-config.js';
import { currentMessageCount, moveToNewSession } from '../../commands/new-command.js';
import { getActivePasteStore } from '../../ui/utils/paste-store.js';
import { retrievePastedText } from '../../ui/utils/paste-cache.js';
import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
import { formatWorkspaceTruth } from '../workspace-runtime.js';

function createManualCompactionConfig(
  config: CompactionConfig,
): CompactionConfig {
  return {
    ...config,
    enabled: true,
  };
}

function printWorkspaceUnchangedNote(context: InteractiveContext): void {
  if (context.runtimeInfo?.workspaceRoot) {
    console.log(chalk.dim(`  Workspace unchanged: ${formatWorkspaceTruth(context.runtimeInfo)}`));
  } else {
    console.log(chalk.dim('  Workspace unchanged.'));
  }
}

export const exitCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['exit'],
    handler: async (_args, context, callbacks) => {
      await callbacks.saveSession();
      if (await callbacks.confirmExit?.() === false) return;
      console.log(chalk.green('\nSession saved. Goodbye!'));
      await callbacks.exit();
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/exit - Exit Interactive Mode\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /exit              ') + 'Save session and exit');
      console.log(chalk.dim('  /quit, /q, /bye    ') + 'Aliases for /exit');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Saves the current conversation session and exits interactive mode.'));
      console.log(chalk.dim('  Sessions can be resumed later with /load or CLI -c option.'));
      console.log(chalk.dim('  Exiting never removes or mutates the current workspace.'));
      console.log();
    },
  };

export const sideCommand: Command = {
    // The fullscreen UI intercepts /side before parsing; only the classic renderer reaches this handler.
    ...BUILTIN_COMMAND_METADATA['side'],
    handler: async () => {
      console.log(chalk.yellow('\n[Side chat needs the fullscreen UI. Unset KODAX_FORCE_CLASSIC_REPL to use it.]'));
    },
  };

export const renameCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['rename'],
    handler: async (args, context, callbacks) => {
      const requested = args.join(' ').trim();
      if (callbacks.renameSession) {
        try {
          const result = await callbacks.renameSession(requested || undefined);
          context.title = result.title;
          console.log(chalk.green(`\nSession renamed: ${result.title}`));
        } catch (error) {
          console.log(chalk.red(`\nFailed to rename session: ${error instanceof Error ? error.message : String(error)}`));
        }
        return;
      }
      // Without a Host the title is derived from the first message on every save, so a local rename would not stick.
      console.log(chalk.yellow('\nRenaming a session requires a connected Host; the title was not changed.'));
    },
  };

export const clearCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['clear'],
    handler: async (_args, context, callbacks) => {
      // A Host replays history by session id, so clearing must move to a new id;
      // the cleared conversation stays resumable instead of being overwritten.
      const previousId = context.sessionId;
      const moved = callbacks.startNewSession !== undefined && await currentMessageCount(context, callbacks) !== 0;
      if (moved) {
        await moveToNewSession(context, callbacks);
      } else {
        context.messages = [];
        callbacks.clearHistory();
      }
      context.contextTokenSnapshot = undefined;
      console.log(chalk.yellow('\n[Conversation cleared]'));
      if (moved) console.log(chalk.dim(`Previous conversation: /resume ${previousId}`));
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/clear - Clear Conversation History\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /clear             ') + 'Start fresh in a new session');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Saves the current conversation and continues in a new, empty session.'));
      console.log(chalk.dim('  The cleared conversation can be resumed later with /resume <id>.'));
      console.log();
    },
  };

export const costCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['cost'],
    handler: async (_args, _context, callbacks) => {
      const report = callbacks.getCostReport?.();
      if (!report) {
        console.log(chalk.dim('\n[No cost data available yet]'));
        return;
      }
      console.log(chalk.cyan('\n' + report));
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/cost - Session Cost Report\n'));
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Shows token usage and estimated cost for the current session,'));
      console.log(chalk.dim('  broken down by provider and AMA role.'));
      console.log();
    },
  };

export const pasteCommand: Command = {
    // Issue 121: inspect a `[Pasted text #N]` placeholder's original content.
    ...BUILTIN_COMMAND_METADATA['paste'],
    handler: async (args) => {
      const sub = args[0]?.toLowerCase();

      if (!sub || sub === 'help') {
        console.log(chalk.cyan('\n/paste - Inspect stored paste contents'));
        console.log(chalk.dim('  /paste list           - Show all pasted text ids in this session'));
        console.log(chalk.dim('  /paste show <id>      - Print the full content of paste #<id>'));
        console.log();
        return;
      }

      const store = getActivePasteStore();
      if (!store) {
        console.log(chalk.yellow('\n[No paste registry active]'));
        console.log(chalk.dim('  The REPL composer is not mounted, or no paste has been captured yet.'));
        return;
      }

      if (sub === 'list') {
        const entries = store.export();
        if (entries.length === 0) {
          console.log(chalk.dim('\n[No pasted content in this session yet]'));
          return;
        }
        console.log(chalk.bold('\nPasted content in this session:\n'));
        for (const entry of entries) {
          const len = entry.content?.length ?? 0;
          const hashTag = entry.contentHash ? ` (hash ${entry.contentHash.slice(0, 8)})` : '';
          console.log(`  ${chalk.cyan(`#${entry.id}`)} ${entry.type} ${len} chars${hashTag}`);
        }
        console.log();
        return;
      }

      if (sub === 'show') {
        const rawId = args[1];
        const id = rawId ? Number.parseInt(rawId, 10) : NaN;
        if (!Number.isFinite(id) || id <= 0) {
          console.log(chalk.yellow('\nUsage: /paste show <id>'));
          return;
        }
        const entry = store.get(id);
        if (!entry) {
          console.log(chalk.dim(`\n[No paste registered with id #${id}]`));
          return;
        }
        let body = entry.content ?? '';
        if (!body && entry.contentHash) {
          const cached = await retrievePastedText(entry.contentHash);
          if (cached) body = cached;
        }
        if (!body) {
          console.log(chalk.yellow(`\n[Paste #${id} has no stored content (hash ${entry.contentHash ?? 'n/a'})]`));
          return;
        }
        console.log(chalk.bold(`\nPasted text #${id} (${body.length} chars):\n`));
        console.log(body);
        console.log();
        return;
      }

      console.log(chalk.yellow(`\n[Unknown /paste subcommand: ${sub}]`));
      console.log(chalk.dim('  Try /paste show <id> or /paste list'));
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/paste - Inspect stored paste contents\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /paste list           - Show all pasted text ids in this session'));
      console.log(chalk.dim('  /paste show <id>      - Print the full content of paste #<id>'));
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  When you paste more than ~800 chars into the input bar, KodaX'));
      console.log(chalk.dim('  replaces the pasted text with a `[Pasted text #N +K lines]` anchor'));
      console.log(chalk.dim('  to keep the UI responsive. The full content is preserved and sent'));
      console.log(chalk.dim('  to the LLM on submit. Use this command to see what was captured.'));
      console.log();
    },
  };

export const compactCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['compact'],
    handler: async (args, context, callbacks, currentConfig) => {
      try {
        // Get custom instructions if provided
        const customInstructions = args.length > 0 ? args.join(' ') : undefined;

        // FEATURE_298 T34 — bound /compact delegates to the Host session
        // command: the Host owns the provider, the compaction domain, and
        // the persisted result; the REPL refreshes its display context.
        if (callbacks.compactSession) {
          console.log(chalk.dim('\n[Compacting conversation...]'));
          callbacks.startCompacting?.();
          try {
            const bound = await callbacks.compactSession.compact({
              sessionId: context.sessionId,
              ...(customInstructions !== undefined ? { customInstructions } : {}),
            });
            if (!bound.compacted) {
              console.log(chalk.green('\n[No compaction needed]'));
              console.log(chalk.dim(`Current token usage: ${bound.tokensBefore.toLocaleString()}\n`));
              return;
            }
            context.contextTokenSnapshot = {
              currentTokens: bound.tokensAfter,
              baselineEstimatedTokens: estimateTokens(context.messages),
              source: context.contextTokenSnapshot?.source ?? 'estimate',
            };
            callbacks.onCompactStats?.({
              tokensBefore: bound.tokensBefore,
              tokensAfter: bound.tokensAfter,
            });
            callbacks.clearHistory?.();
            // Keep the local lineage coherent with the Host's compacted
            // journal (Esc+Esc re-runs derive from it).
            context.lineage = await callbacks.refreshSessionLineage?.() ?? context.lineage;
            console.log(chalk.green(`\n[Compaction complete: ${Math.round(bound.tokensBefore / 1000)}k -> ${Math.round(bound.tokensAfter / 1000)}k tokens, ${Math.round((1 - bound.tokensAfter / bound.tokensBefore) * 100)}% reduced]`));
            console.log();
          } finally {
            callbacks.stopCompacting?.();
          }
          return;
        }

        // Load compaction config
        const config = {
          ...await loadCompactionConfig(context.gitRoot),
          ...Object.fromEntries(Object.entries(callbacks.createKodaXOptions?.().compaction ?? {})
            .filter(([, value]) => value !== undefined)),
        };

        // Get provider instance
        const providerName = currentConfig.provider;
        const provider = resolveProvider(providerName);

        if (!provider) {
          console.log(chalk.red(`\n[Provider not found: ${providerName}]`));
          return;
        }

        // Get contextWindow:
        //   user config (manual override)
        //   > active model descriptor (FEATURE_098)
        //   > provider default
        //   > 200k fallback
        const contextWindow = config.contextWindow
          ?? provider.getEffectiveContextWindow?.(currentConfig.model)
          ?? provider.getContextWindow?.()
          ?? 200000;
        const currentTokens = context.contextTokenSnapshot?.currentTokens ?? estimateTokens(context.messages);
        const manualConfig = createManualCompactionConfig(config);

        console.log(chalk.dim('\n[Compacting conversation...]'));

        // Start compacting indicator
        callbacks.startCompacting?.();

        try {
          // Manual compaction bypasses threshold comparison; automatic compaction remains on.
          const result = await runInSessionScope(context.sessionId, () => compact(
            context.messages,
            manualConfig,
            provider,
            contextWindow,
            customInstructions,
            undefined,
            currentTokens,
            CODING_SUMMARY_PROMPT,
            CODING_UPDATE_SUMMARY_PROMPT,
            currentConfig.model,
            true,
            provider.getEffectiveMaxOutputTokens(currentConfig.model),
          ));

          if (!result.compacted) {
            console.log(chalk.green('\n[No compaction needed]'));
            console.log(chalk.dim(`Current token usage: ${result.tokensBefore.toLocaleString()}\n`));
            return;
          }

          const attached = await applyPostCompactAttachments({
            compacted: result.messages, artifactLedger: result.artifactLedger ?? [],
            tokensBefore: result.tokensBefore, tokensAfter: result.tokensAfter,
            capacity: { contextWindow, reservedResponseTokens: provider.getEffectiveMaxOutputTokens(currentConfig.model),
              fixedInputTokens: Math.max(0, currentTokens - estimateTokens(context.messages)) },
          });
          const previous = { messages: context.messages, lineage: context.lineage, title: context.title,
            artifactLedger: context.artifactLedger, contextTokenSnapshot: context.contextTokenSnapshot,
            sessionSnapshotDirty: context.sessionSnapshotDirty };
          const anchor = { summary: result.summary ?? '', tokensBefore: result.tokensBefore,
            tokensAfter: result.tokensAfter, ...result.anchor, reason: 'manual' };
          const exactBase = createSessionLineage(context.messages, context.lineage);
          const lineage = applySessionCompaction(exactBase, attached.compacted, anchor,
            attached.postCompactAttachmentsForLineage);
          const messages = getSessionMessagesFromLineage(lineage);
          const tokensAfter = Math.max(0, currentTokens - estimateTokens(context.messages)) + estimateTokens(messages);
          const latestCompaction = [...lineage.entries].reverse().find(entry => entry.type === 'compaction');
          context.lineage = { ...lineage, entries: lineage.entries.map(entry =>
            entry.type === 'compaction' && entry.id === latestCompaction?.id
              ? { ...entry, tokensAfter } : entry) };
          context.messages = messages;
          context.artifactLedger = result.artifactLedger ?? context.artifactLedger;
          context.sessionSnapshotDirty = true;
          context.contextTokenSnapshot = {
            currentTokens: tokensAfter,
            baselineEstimatedTokens: estimateTokens(context.messages),
            source: context.contextTokenSnapshot?.source ?? 'estimate',
          };
          try {
            await callbacks.saveSession(context.lineage);
          } catch (error) {
            Object.assign(context, previous);
            throw error;
          }

          // Push the post-compact token count into the UI layer's live
          // counter. `contextUsage` in InkREPL reads `liveTokenCount`
          // before `context.contextTokenSnapshot`, so without this hook
          // the status bar would keep showing the stale pre-compact
          // value despite the snapshot above being up to date.
          callbacks.onCompactStats?.({
            tokensBefore: result.tokensBefore,
            tokensAfter,
          });

          // Clear UI history so it can be rebuilt from the compacted messages.
          // This keeps the summary and protected recent context visible.
          callbacks.clearHistory?.();

          // Display statistics
          console.log(chalk.green(`\n[Compaction complete: ${Math.round(result.tokensBefore / 1000)}k -> ${Math.round(tokensAfter / 1000)}k tokens, ${Math.round((1 - tokensAfter / result.tokensBefore) * 100)}% reduced]`));
          console.log();
        } finally {
          // Stop compacting indicator
          callbacks.stopCompacting?.();
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.log(chalk.red(`\n[Compaction failed: ${errorMessage}]\n`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/compact - Manual Context Compaction\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /compact           ') + 'Compact conversation with default instructions');
      console.log(chalk.dim('  /compact <text>    ') + 'Compact with custom instructions for the summary');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Manually triggers context compaction using LLM-generated summaries.'));
      console.log(chalk.dim('  All eligible older messages are replaced atomically with a structured checkpoint.'));
      console.log(chalk.dim('  Automatic large compaction is always enabled; /compact bypasses its trigger comparison.'));
      console.log();
      console.log(chalk.bold('What it does:'));
      console.log(chalk.dim('  1. Protects 20% of the effective trigger as recent raw context'));
      console.log(chalk.dim('  2. Summarizes the complete eligible prefix in one atomic wave'));
      console.log(chalk.dim('  3. Tracks files that were read/modified in the conversation'));
      console.log(chalk.dim('  4. Replaces old messages with summary to save tokens'));
      console.log();
      console.log(chalk.bold('Configuration:'));
      console.log(chalk.dim('  Config file: ~/.kodax/config.json'));
      console.log(chalk.dim('  Settings:'));
      console.log(chalk.dim('    - compaction.triggerPercent: 15-90, default 75'));
      console.log(chalk.dim('    - compaction.triggerTokens: Optional absolute token threshold; 0 disables this limiter'));
      console.log(chalk.dim('    - The smaller percentage/absolute threshold wins'));
      console.log(chalk.dim('    - compaction.enabled: deprecated and ignored; automatic compaction stays on'));
      console.log(chalk.dim('    - compaction.contextWindow: Optional token-window override'));
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /compact                        ') + '# Compact with default instructions');
      console.log(chalk.dim('  /compact focus on auth logic    ') + '# Emphasize authentication in summary');
      console.log();
      console.log(chalk.dim('  See also: /help status (shows token usage)'));
      console.log();
    },
  };

export const saveCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['save'],
    handler: async (_args, context, callbacks) => {
      await callbacks.saveSession();
      console.log(chalk.green('\n[Session saved]'));
      printWorkspaceUnchangedNote(context);
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/save - Save Current Session\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /save              ') + 'Save current conversation to session storage');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Manually saves the current conversation session.'));
      console.log(chalk.dim('  Sessions are auto-saved after each message, but you can'));
      console.log(chalk.dim('  use this to ensure the session is persisted.'));
      console.log(chalk.dim('  Saving updates session storage only; the current workspace stays untouched.'));
      console.log();
      console.log(chalk.dim('  See also: /help load, /help sessions'));
      console.log();
    },
  };

export const loadCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['load'],
    handler: async (args, _context, callbacks) => {
      if (args.length === 0) {
        console.log(chalk.red('\n[Usage: /load <session-id>]'));
        return callbacks.listSessions();
      }
      const status = await callbacks.loadSession(args[0]!);
      if (status === 'missing') {
        console.log(chalk.red(`\n[Session not found: ${args[0]}]`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/load - Load a Saved Session\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /load              ') + 'List available sessions');
      console.log(chalk.dim('  /load <session-id> ') + 'Load a specific session');
      console.log(chalk.dim('  /resume <id>       ') + 'Alias for /load');
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /load              ') + '# See all sessions');
      console.log(chalk.dim('  /load <session-id>  ') + '# Load session by ID');
      console.log();
      console.log(chalk.bold('Workspace behavior:'));
      console.log(chalk.dim('  /load can resume sessions from sibling workspaces in the same canonical repo.'));
      console.log(chalk.dim('  If a saved workspace is unavailable, KodaX explains the fallback before loading.'));
      console.log();
      console.log(chalk.dim('  See also: /help sessions, /help save'));
      console.log();
    },
  };

export const treeCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['tree'],
    handler: async (args, _context, callbacks) => {
      if (args.length === 0) {
        await callbacks.printSessionTree?.();
        return;
      }

      const subcommand = args[0]?.trim().toLowerCase();
      if (subcommand === 'label') {
        if (args.length < 3) {
          console.log(chalk.red('\n[Usage: /tree label <entry-id|label> <name>]'));
          return;
        }
        const success = await callbacks.labelSessionBranch?.(args[1]!, args.slice(2).join(' '));
        if (!success) {
          console.log(chalk.red(`\n[Tree entry not found: ${args[1]}]`));
        }
        return;
      }

      if (subcommand === 'unlabel') {
        if (args.length < 2) {
          console.log(chalk.red('\n[Usage: /tree unlabel <entry-id|label>]'));
          return;
        }
        const success = await callbacks.labelSessionBranch?.(args[1]!, undefined);
        if (!success) {
          console.log(chalk.red(`\n[Tree entry not found: ${args[1]}]`));
        }
        return;
      }

      const status = await callbacks.switchSessionBranch?.(args[0]!);
      if (status === 'missing') {
        console.log(chalk.red(`\n[Tree entry not found: ${args[0]}]`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/tree - Inspect Session Lineage\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /tree                              ') + 'Show the current session tree');
      console.log(chalk.dim('  /tree <entry-id|label>             ') + 'Jump to a previous branch point');
      console.log(chalk.dim('  /tree label <entry-id|label> <name>') + 'Attach a lightweight checkpoint label');
      console.log(chalk.dim('  /tree unlabel <entry-id|label>     ') + 'Clear an existing checkpoint label');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Session history is stored as a branchable tree. Use /tree to'));
      console.log(chalk.dim('  inspect the lineage, revisit an earlier branch safely, and add'));
      console.log(chalk.dim('  bookmark-style checkpoint labels without changing git state.'));
      console.log();
    },
  };

export const forkCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['fork'],
    handler: async (args, _context, callbacks) => {
      const status = await callbacks.forkSession?.(args[0]);
      if (status === 'failed') {
        console.log(chalk.red(`\n[Unable to fork session${args[0] ? ` from ${args[0]}` : ''}]`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/fork - Export a Branch to a New Session\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /fork                 ') + 'Fork from the active branch');
      console.log(chalk.dim('  /fork <entry-id|label>') + 'Fork from a selected tree node');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Creates a new session file from the selected branch so you can'));
      console.log(chalk.dim('  continue there without mutating the current session lineage.'));
      console.log();
    },
  };

export const rewindCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['rewind'],
    handler: async (args, _context, callbacks) => {
      const status = await callbacks.rewindSession?.(args[0]);
      if (status === 'failed') {
        console.log(chalk.red(`\n[Unable to rewind${args[0] ? ` to ${args[0]}` : ' — no previous turn found'}]`));
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/rewind - Rewind Session to a Previous Point\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /rewind                 ') + 'Rewind to the previous user input');
      console.log(chalk.dim('  /rewind <entry-id|label>') + 'Rewind to a specific tree node');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Truncates the session after the target entry. Unlike /fork,'));
      console.log(chalk.dim('  this modifies the current session in place. The rewind event'));
      console.log(chalk.dim('  is recorded in the lineage for auditability.'));
      console.log();
      console.log(chalk.yellow('  ⚠ This is irreversible. Use /fork first to preserve a copy.'));
      console.log();
    },
  };

export const sessionsCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['sessions'],
    handler: async (_args, _context, callbacks) => {
      return callbacks.listSessions();
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/sessions - List Saved Sessions\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /sessions          ') + 'List all saved sessions');
      console.log(chalk.dim('  /ls, /list         ') + 'Aliases for /sessions');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Shows recent conversation sessions with their IDs,'));
      console.log(chalk.dim('  message counts, titles, and workspace truth. Use /load <id> to resume.'));
      console.log(chalk.dim('  This keeps sibling worktree sessions inspectable without a persistent cockpit.'));
      console.log();
      console.log(chalk.dim('  See also: /help load, /help delete'));
      console.log();
    },
  };

export const historyCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['history'],
    handler: async (_args, _context, callbacks) => {
      return callbacks.printHistory();
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/history - Show Conversation History\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /history           ') + 'Display recent messages in current session');
      console.log(chalk.dim('  /hist              ') + 'Alias for /history');
      console.log();
      console.log(chalk.bold('Description:'));
      console.log(chalk.dim('  Shows the last 20 messages in the current conversation.'));
      console.log(chalk.dim('  Useful for reviewing what has been discussed.'));
      console.log();
    },
  };

export const deleteCommand: Command = {
    ...BUILTIN_COMMAND_METADATA['delete'],
    handler: async (args, context, callbacks) => {
      if (args.length === 0) {
        console.log(chalk.red('\n[Usage: /delete <session-id> or /delete all]'));
        return callbacks.listSessions();
      }
      if (args[0] === 'all') {
        await callbacks.deleteAllSessions?.();
        console.log(chalk.green('\n[All sessions deleted]'));
        printWorkspaceUnchangedNote(context);
      } else {
        await callbacks.deleteSession?.(args[0]!);
        console.log(chalk.green(`\n[Session deleted: ${args[0]}]`));
        printWorkspaceUnchangedNote(context);
      }
    },
    detailedHelp: () => {
      console.log(chalk.cyan('\n/delete - Delete Saved Sessions\n'));
      console.log(chalk.bold('Usage:'));
      console.log(chalk.dim('  /delete            ') + 'Show usage (lists sessions)');
      console.log(chalk.dim('  /delete <id>       ') + 'Delete a specific session');
      console.log(chalk.dim('  /delete all        ') + 'Delete ALL sessions');
      console.log(chalk.dim('  /rm, /del          ') + 'Aliases for /delete');
      console.log();
      console.log(chalk.bold('Examples:'));
      console.log(chalk.dim('  /delete <session-id>') + '# Delete specific session');
      console.log(chalk.dim('  /delete all        ') + '# Delete all sessions');
      console.log();
      console.log(chalk.bold('Workspace behavior:'));
      console.log(chalk.dim('  Deletes saved session records only.'));
      console.log(chalk.dim('  Current workspaces and checkouts remain untouched.'));
      console.log();
      console.log(chalk.yellow('  Warning: /delete all cannot be undone!'));
      console.log();
    },
  };

