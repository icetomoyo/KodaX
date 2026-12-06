import type { KodaXShellSandboxObservation } from "@kodax-ai/coding";

export interface SurfaceNotification {
  id: string;
  text: string;
  tone?: "info" | "warning";
}

export interface BuildFooterNotificationsOptions {
  historySearchQuery: string;
  isHistorySearchActive: boolean;
  historySearchMatchCount: number;
  pendingInputCount: number;
  maxPendingInputs: number;
}

export function buildFooterNotifications(
  options: BuildFooterNotificationsOptions,
): SurfaceNotification[] {
  const notifications: SurfaceNotification[] = [];

  if (
    options.historySearchQuery.trim().length > 0
    && options.isHistorySearchActive
    && options.historySearchMatchCount === 0
  ) {
    notifications.push({
      id: "search-empty",
      text: "No transcript matches yet",
      tone: "info",
    });
  }

  if (options.pendingInputCount >= options.maxPendingInputs) {
    notifications.push({
      id: "queue-full",
      text: `Queued follow-up limit reached (${options.maxPendingInputs})`,
      tone: "warning",
    });
  }

  return notifications;
}

/**
 * The hint line reflects the latest sandbox state instead of logging each command,
 * so a session stuck on host fallback shows one notice rather than one per call.
 * `not_selected` carries no sandbox health, so it keeps the current notice.
 */
export function nextSandboxFooterNotice(
  current: string | undefined,
  observation: KodaXShellSandboxObservation,
): string | undefined {
  if (observation.state === "fallback") {
    return "Sandbox unavailable: shell commands run with host permissions (kodax sandbox doctor)";
  }
  if (observation.state !== "applied") return current;
  const degraded = observation.degradedReadRoots ?? [];
  const [firstRoot] = degraded;
  if (firstRoot === undefined) return undefined;
  const first = firstRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? firstRoot;
  const more = degraded.length > 1 ? ` (+${degraded.length - 1} more)` : "";
  return `Sandbox cannot read ${first}${more}; run kodax sandbox setup`;
}

export interface BuildStashNoticeTextOptions {
  inputText: string;
  isTranscriptMode: boolean;
  isHistorySearchActive: boolean;
}

export function buildStashNoticeText(
  options: BuildStashNoticeTextOptions,
): string | undefined {
  if (!options.inputText.trim()) {
    return undefined;
  }

  if (options.isTranscriptMode || options.isHistorySearchActive) {
    return "Draft preserved while viewing transcript";
  }

  return undefined;
}
