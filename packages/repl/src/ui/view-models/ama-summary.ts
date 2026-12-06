import type {
  KodaXAgentMode,
  KodaXChildFanoutClass,
  KodaXManagedTaskStatusEvent,
} from "@kodax-ai/coding";
import {
  buildBackgroundTaskViewModel,
  type BackgroundTaskViewModel,
} from "./background-task.js";

export function formatAmaWorkStripText(
  fanoutClass?: KodaXChildFanoutClass,
  count?: number,
): string | undefined {
  if (!fanoutClass || !count || count <= 0) {
    return undefined;
  }

  switch (fanoutClass) {
    case "finding-validation":
      return `Validating ${count} finding${count === 1 ? "" : "s"}`;
    case "module-triage":
      return `Scanning ${count} module${count === 1 ? "" : "s"}`;
    case "evidence-scan":
      return `Parallel evidence pass (${count})`;
    case "hypothesis-check":
      return `Checking ${count} hypothesis${count === 1 ? "" : "es"}`;
    default:
      return undefined;
  }
}

type ManagedAmaSummaryStatus = Pick<
  KodaXManagedTaskStatusEvent,
  "agentMode" | "childFanoutClass" | "childFanoutCount" | "activeWorkerTitle" | "phase"
>;

export interface AmaSummaryViewModel {
  workStripText?: string;
  backgroundTask: BackgroundTaskViewModel;
}

export function buildAmaWorkStripFromStatus(
  status: Pick<
    KodaXManagedTaskStatusEvent,
    "agentMode" | "childFanoutClass" | "childFanoutCount"
  > | null | undefined,
  isLoading: boolean,
): string | undefined {
  if (!isLoading || !status || status.agentMode !== "ama") {
    return undefined;
  }

  return formatAmaWorkStripText(
    status.childFanoutClass,
    status.childFanoutCount,
  );
}

export function buildAmaSummaryViewModel(options: {
  status: ManagedAmaSummaryStatus | null | undefined;
  isLoading: boolean;
  agentMode: KodaXAgentMode;
  parallelTextOverride?: string;
  currentTool?: string;
  toolInputCharCount?: number;
  toolInputContent?: string;
  liveActivityLabel?: string;
  isThinkingActive?: boolean;
}): AmaSummaryViewModel {
  const workStripText = buildAmaWorkStripFromStatus(
    options.status,
    options.isLoading,
  );

  return {
    workStripText,
    backgroundTask: buildBackgroundTaskViewModel({
      isLoading: options.isLoading,
      showPrimary: Boolean(options.parallelTextOverride ?? workStripText),
      activeWorkerTitle: options.status?.activeWorkerTitle,
      activePhase:
        options.status?.phase
        ?? (options.agentMode === "ama" ? 'AMA active' : undefined),
      parallelText: options.parallelTextOverride ?? workStripText,
      currentTool: options.currentTool,
      toolInputCharCount: options.toolInputCharCount,
      toolInputContent: options.toolInputContent,
      liveActivityLabel: options.liveActivityLabel,
      isThinkingActive: options.isThinkingActive,
    }),
  };
}
