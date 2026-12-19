/** Conversation-level lifecycle. Legacy `plan_ready` states auto-advance into development. */
export type Phase =
  "idle" | "planning" | "plan_ready" | "developing" | "testing" | "complete" | "stopped";

/** What the extension is doing right now inside a phase. */
export type RunStatus =
  | "idle"
  | "inserting"
  | "sending"
  | "streaming"
  | "cooldown"
  | "awaiting_user"
  | "paused"
  | "error"
  | "complete";

export type MarkerStatus =
  "CONTINUE" | "NEEDS_INPUT" | "PLAN_READY" | "TESTING" | "COMPLETE" | "ERROR";

/** Parsed from the fenced `chatfreept` block at the tail of the last assistant message. */
export interface Marker {
  status: MarkerStatus;
  version: number;
  phase?: string;
  repo?: string;
  item?: string;
  note?: string;
  url?: string;
  branch?: string;
  issue?: string;
  pr?: string;
  ci?: string;
  checks?: string;
  actions?: string;
  /** The exact text the marker was parsed from, for the activity log. */
  raw: string;
}

export type PageSignal = "rate-limit" | "logged-out" | "network-error" | "conversation-full";

export type ErrorCode =
  | "composer-insert-failed"
  | "send-failed"
  | "stream-stuck"
  | "rate-limited"
  | "logged-out"
  | "network-error"
  | "marker-missing"
  | "cap-reached"
  | "selector-broken"
  | "conversation-full"
  | "repo-required"
  | "repo-mismatch";

export type RepoMode = "new" | "existing";

export interface ActivityEntry {
  at: number;
  kind: "info" | "send" | "marker" | "warn" | "error";
  text: string;
}

export interface RunState {
  v: 1;
  conversationId: string;
  phase: Phase;
  status: RunStatus;
  idea: string;
  /** Initial plan has not reached the durable pre-send boundary. */
  initialPlanPending?: true;
  /** Initial prompt attaches to an established conversation instead of creating a new plan. */
  resumeExisting?: true;
  repoMode: RepoMode;
  /** Legacy repository input retained for v1 persisted-run compatibility. */
  repoName: string;
  /** Locked owner/name for this ChatGPT conversation. Once set, it never changes in-place. */
  repo?: string;
  lastMarker?: Marker;
  planSummary?: string;
  pauseReason?: string;
  errorCode?: ErrorCode;
  /** Legacy persisted control. Continuous mode now always behaves as enabled. */
  autoContinueEnabled?: boolean;
  /** Legacy single-message queue retained for persisted v1 compatibility. */
  queuedUserText?: string;
  /** Ordered user-authored messages sent before generic automatic continuation. */
  queuedUserTexts?: string[];
  /** Last native draft accepted into the queue, until its editor clear is acknowledged. */
  queuedDraftText?: string;
  /** Reserved queue message retained until native send confirmation. */
  pendingQueuedUserText?: string;
  /** Stable user turn preceding a reserved queue submission. */
  pendingQueueBaselineUserKey?: string;
  /** Completed assistant reply retained until the reserved delivery is verified. */
  pendingQueueReply?: { marker: Marker | null; text: string; assistantKey?: string };
  /** Most recent human-authored project/reply/queued message for the integrated status surface. */
  lastUserText?: string;
  /** Last accepted ChatGPT lifecycle signal used by the durable checkpoint summary. */
  lastLifecycleSignal?: string;
  /** Number of automatic continuation sends in this phase; informational only. */
  autoSends: number;
  /** A max-length rollover is waiting to seed this new ChatGPT conversation. */
  handoffPending?: boolean;
  /** Unique native prompt receipt, retained when the pending conversation gains a real ID. */
  handoffReceipt?: string;
  /** Prevents replaying a rollover when an exhausted source chat is revisited. */
  handoffStarted?: boolean;
  /** Marker-recovery nudges since the last successful marker parse. Max 1. */
  nudges: number;
  /** Assistant replies since the last full-contract injection (refresh every N). */
  repliesSinceContract: number;
  /** Absolute epoch-ms deadline for a persisted auto-continue cooldown. */
  cooldownUntil?: number;
  /** Durable identity of the assistant turn already consumed by the state machine. */
  lastProcessedAssistantKey?: string;
  /** Assistant turn present when the current reply was armed; never consume it as the new reply. */
  replyBaselineAssistantKey?: string;
  startedAt: number;
  updatedAt: number;
  log: ActivityEntry[];
}

export interface Settings {
  v: 1;
  continueMessage: string;
  /** Legacy compatibility value; continuous mode no longer stops at this count. */
  autoContinueCap: number;
  sendDelayMs: number;
  /** Quiet time after the last mutation before a reply counts as finished. */
  quietMs: number;
  /** Quiet time while a tool-call indicator is visible (MCP calls stall token output). */
  toolQuietMs: number;
  maxStreamMinutes: number;
  /** Re-inject the compact operating contract every N auto-continues. */
  contractRefreshEvery: number;
  notificationsEnabled: boolean;
  /** owner/name of the repo holding the CI-Pipline control plane template. */
  templateRepo: string;
}

export const DEFAULT_SETTINGS: Settings = {
  v: 1,
  continueMessage: "continue. (End with your CHATFREEPT status block.)",
  autoContinueCap: 50,
  sendDelayMs: 8000,
  quietMs: 3000,
  toolQuietMs: 10000,
  maxStreamMinutes: 20,
  contractRefreshEvery: 12,
  notificationsEnabled: true,
  templateRepo: "mlookhere/CI-Pipline",
};

/** Messages from content script to the background service worker. */
export type BgRequest =
  { type: "notify"; title: string; message: string } | { type: "badge"; text: string };

/** Messages from the background service worker to the content script. */
export type ContentRequest = { type: "toggle-panel" };
