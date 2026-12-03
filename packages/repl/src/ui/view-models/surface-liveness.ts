import { ToolCallStatus } from "../types.js";
import type { ClientSessionActivity } from "@kodax-ai/coding/client-contract";
import { t } from "../../common/i18n.js";
import { estimateOutputTokens } from "../../common/streaming-token-estimate.js";
import { formatTokenCount } from "../../common/token-format.js";

export interface SurfaceLivenessStreamingState {
  isThinking: boolean;
  thinkingCharCount: number;
  currentTool?: string;
  activeToolCalls: Array<{ status: ToolCallStatus }>;
  toolInputCharCount: number;
  toolInputContent: string;
  isCompacting: boolean;
}

export interface SurfaceLivenessManagedState {
  phase?: "starting" | "routing" | "preflight" | "round" | "worker" | "upgrade" | "verifying" | "completed";
  harnessProfile?: string;
  workerTitle?: string;
}

export interface BusyStatusInput {
  activeToolCount?: number;
  currentTool?: string;
  isThinkingActive?: boolean;
  thinkingCharCount?: number;
  isCompacting?: boolean;
  toolInputCharCount?: number;
  toolInputContent?: string;
  managedPhase?: SurfaceLivenessManagedState["phase"];
  managedHarnessProfile?: string;
  managedWorkerTitle?: string;
}

/** Display Host estimates consistently; old Hosts may omit the estimate. */
export function formatStreamingActivity(streaming: NonNullable<ClientSessionActivity['streaming']>): string {
  const label = streaming.kind === 'thinking' ? 'Thinking' : `Receiving ${streaming.toolName}`;
  return streaming.estimatedTokenCount === undefined
    ? label : `${label} (~${formatTokenCount(streaming.estimatedTokenCount)} tokens)`;
}

function formatToolAction(currentTool: string): string {
  const name = currentTool.toLowerCase();
  if (
    name.includes("read")
    || name.includes("view")
    || name.includes("search")
    || name.includes("list")
    || name.includes("find")
    || name.includes("browser")
    || name.includes("get")
  ) {
    return "Read";
  }
  if (
    name.includes("write")
    || name.includes("replace")
    || name.includes("edit")
    || name.includes("modify")
  ) {
    return "Edit";
  }
  if (name.includes("command") || name.includes("bash") || name.includes("terminal")) {
    return "Bash";
  }
  if (
    name.includes("ask")
    || name.includes("notify")
    || name.includes("user")
    || name.includes("question")
  ) {
    return "Ask";
  }
  if (name.includes("think") || name.includes("reason")) {
    return "Think";
  }
  return currentTool;
}

function formatThinkingStatus(label: string, thinkingCharCount?: number): string {
  return thinkingCharCount && thinkingCharCount > 0
    ? `${label} (~${formatTokenCount(estimateOutputTokens(thinkingCharCount))} tokens)`
    : label;
}

function formatToolStatus(
  currentTool: string,
  toolInputCharCount?: number,
  toolInputContent?: string,
): string {
  const action = formatToolAction(currentTool);
  if (toolInputContent) {
    return `${action} (${toolInputContent}...)`;
  }
  if (toolInputCharCount && toolInputCharCount > 0) {
    return `${action} (~${formatTokenCount(estimateOutputTokens(toolInputCharCount))} tokens)`;
  }
  return action;
}

export function buildBusyStatusText({
  activeToolCount,
  currentTool,
  isThinkingActive,
  thinkingCharCount,
  isCompacting,
  toolInputCharCount,
  toolInputContent,
  managedPhase,
  managedHarnessProfile,
  managedWorkerTitle,
}: BusyStatusInput): string | undefined {
  const runningToolsLabel = activeToolCount && activeToolCount > 0
    ? `${activeToolCount} tool${activeToolCount === 1 ? "" : "s"} running`
    : undefined;

  if (isCompacting) {
    return "Compacting";
  }

  if (managedPhase === "routing") {
    if (runningToolsLabel) {
      return `Routing - ${runningToolsLabel}`;
    }
    if (currentTool) {
      return `Routing - ${formatToolStatus(currentTool, toolInputCharCount, toolInputContent)}`;
    }
    if (isThinkingActive) {
      return formatThinkingStatus("Routing", thinkingCharCount);
    }
    return "Routing";
  }

  if (managedPhase === "preflight") {
    // f23a7cb1 follow-up — V1 set workerTitle="Scout"; V2 (FEATURE_114
    // Slice 7) sets workerTitle="Worker". Original code wrapped the
    // title in `Scout - {title}` which stamped a stale "Scout -" prefix
    // onto V2 sessions where workerTitle already IS the entry role.
    // managedWorkerTitle is the authoritative entry-agent label for the
    // current chain — use it directly; fall back to "Scout" only when
    // the preflight ran without setting a title.
    const phaseLabel = managedWorkerTitle ?? "Scout";
    if (runningToolsLabel) {
      return `${phaseLabel} - ${runningToolsLabel}`;
    }
    if (currentTool) {
      return `${phaseLabel} - ${formatToolStatus(currentTool, toolInputCharCount, toolInputContent)}`;
    }
    if (isThinkingActive) {
      return formatThinkingStatus(phaseLabel, thinkingCharCount);
    }
    return phaseLabel;
  }

  if (managedPhase === "verifying") {
    return "Verifying";
  }

  if (managedHarnessProfile) {
    const roleLabel = managedWorkerTitle ?? "Worker";
    if (runningToolsLabel) {
      return `${roleLabel} - ${runningToolsLabel}`;
    }
    if (currentTool) {
      return `${roleLabel} - ${formatToolStatus(currentTool, toolInputCharCount, toolInputContent)}`;
    }
    if (isThinkingActive) {
      return formatThinkingStatus(roleLabel, thinkingCharCount);
    }
    return roleLabel;
  }

  if (runningToolsLabel) {
    return runningToolsLabel;
  }
  if (currentTool) {
    return formatToolStatus(currentTool, toolInputCharCount, toolInputContent);
  }
  if (isThinkingActive) {
    return formatThinkingStatus("Thinking", thinkingCharCount);
  }
  return undefined;
}

export type PromptWaitingReason = "confirm" | "select" | "input";

export interface PromptActivityViewModel {
  kind: "busy" | "waiting";
  text: string;
  showSpinner: boolean;
}

export interface ShouldRenderPromptActivityInFooterOptions {
  activity?: PromptActivityViewModel;
}

export function shouldRenderPromptActivityInFooter(
  options: ShouldRenderPromptActivityInFooterOptions,
): boolean {
  return Boolean(options.activity);
}

export interface BuildPromptActivityTextOptions {
  isTranscriptMode: boolean;
  isLoading: boolean;
  streamingState: SurfaceLivenessStreamingState;
  managedState?: SurfaceLivenessManagedState;
  workflowBuilderMessage?: string;
  backgroundWorkflowMessage?: string;
  waitingReason?: PromptWaitingReason;
}

function formatPromptWaitingText(reason: PromptWaitingReason): string {
  switch (reason) {
    case "confirm":
      return t("waiting.confirm");
    case "select":
      return t("waiting.select");
    case "input":
      return t("waiting.input");
  }
}

export interface BuildPromptPlaceholderTextOptions {
  isLoading: boolean;
  canQueueFollowUps: boolean;
  waitingReason?: PromptWaitingReason;
}

export function buildPromptPlaceholderText(
  options: BuildPromptPlaceholderTextOptions,
): string {
  if (options.waitingReason === "confirm") {
    return t("placeholder.confirm");
  }
  if (options.waitingReason === "select") {
    return t("placeholder.select");
  }
  if (options.waitingReason === "input") {
    return t("placeholder.input");
  }
  if (options.isLoading) {
    return options.canQueueFollowUps
      ? t("placeholder.queue")
      : t("placeholder.busy");
  }
  return t("placeholder.idle");
}

export function buildPromptActivityViewModel(
  options: BuildPromptActivityTextOptions,
): PromptActivityViewModel | undefined {
  if (options.isTranscriptMode) {
    return undefined;
  }

  if (options.waitingReason) {
    return {
      kind: "waiting",
      text: formatPromptWaitingText(options.waitingReason),
      showSpinner: false,
    };
  }

  if (options.workflowBuilderMessage) {
    return {
      kind: "busy",
      text: options.workflowBuilderMessage,
      showSpinner: true,
    };
  }

  if (options.backgroundWorkflowMessage) {
    return {
      kind: "busy",
      text: options.backgroundWorkflowMessage,
      showSpinner: true,
    };
  }

  if (!options.isLoading) {
    return undefined;
  }

  const text = buildBusyStatusText({
    activeToolCount: options.streamingState.activeToolCalls.filter(
      (tool) => tool.status === ToolCallStatus.Executing,
    ).length,
    currentTool: options.streamingState.currentTool,
    isThinkingActive: options.streamingState.isThinking,
    thinkingCharCount: options.streamingState.thinkingCharCount,
    isCompacting: options.streamingState.isCompacting,
    toolInputCharCount: options.streamingState.toolInputCharCount,
    toolInputContent: options.streamingState.toolInputContent,
    managedPhase: options.managedState?.phase,
    managedHarnessProfile: options.managedState?.harnessProfile,
    managedWorkerTitle: options.managedState?.workerTitle,
  });

  return {
    kind: "busy",
    text: text ?? "Thinking",
    showSpinner: true,
  };
}

export function buildPromptActivityText(
  options: BuildPromptActivityTextOptions,
): string | undefined {
  return buildPromptActivityViewModel(options)?.text;
}
