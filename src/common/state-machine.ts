import { normalizeRepositoryInput } from "./repository";
import type {
  ActivityEntry,
  ErrorCode,
  Marker,
  PageSignal,
  RepoMode,
  RunState,
  Settings,
} from "./types";

export type MachineEvent =
  | {
      type: "USER_START";
      idea: string;
      repoMode: RepoMode;
      repoName: string;
      resumeExisting?: true;
    }
  | { type: "USER_UPDATE_DRAFT"; idea: string; repoName: string }
  | { type: "USER_START_DEVELOPMENT" }
  | { type: "USER_PAUSE" }
  | {
      type: "USER_RESUME";
      lastUserText?: string;
      resumeMode?: "continue" | "wait" | "recover" | "attach" | "handoff";
      baselineAssistantKey?: string;
    }
  | { type: "USER_STOP" }
  | { type: "USER_NEW_PROJECT" }
  | { type: "USER_REPLY"; text: string }
  | { type: "USER_SET_AUTO_CONTINUE"; enabled: boolean }
  | { type: "USER_QUEUE_NEXT"; text: string; nativeDraft?: boolean }
  | { type: "USER_QUEUE_DRAFT_CLEARED"; text: string }
  | { type: "USER_REMOVE_QUEUE"; index: number }
  | { type: "USER_MOVE_QUEUE"; index: number; direction: -1 | 1 }
  | { type: "USER_CLEAR_QUEUE" }
  | { type: "USER_RESOLVE_QUEUE"; delivered: boolean }
  | { type: "INSERT_OK"; baselineAssistantKey?: string; baselineUserKey?: string }
  | { type: "INSERT_FAIL"; detail: string; retryInitialPlan?: boolean }
  | { type: "SEND_OK" }
  | { type: "SEND_FAIL"; detail: string }
  | { type: "REPLY_EXPECTED"; baselineAssistantKey?: string; baselineUserKey?: string }
  | { type: "QUEUE_DELIVERY_CONFIRMED" }
  | { type: "STREAM_STARTED" }
  | {
      type: "REPLY_COMPLETE";
      marker: Marker | null;
      text: string;
      assistantKey?: string;
    }
  | { type: "STREAM_STUCK" }
  | { type: "STREAM_INTERRUPTED"; reason?: string }
  | { type: "PERMISSION_REQUIRED" }
  | { type: "COOLDOWN_ELAPSED" }
  | { type: "RECOVERY_CONTINUE" }
  | { type: "RECOVER_UNSUBMITTED_QUEUE" }
  | { type: "RESUME_RECHECK_FAILED" }
  | { type: "HANDOFF_READY" }
  | { type: "RESTORE_CHECKPOINT"; marker: Marker; assistantKey: string }
  | { type: "PAGE_SIGNAL"; signal: PageSignal };

export type PromptKind =
  | "plan"
  | "develop"
  | "continue"
  | "contract_refresh"
  | "nudge"
  | "handoff"
  | "user_text"
  | "queued_user_text";

export type Effect =
  | { do: "insertAndSend"; kind: PromptKind; text?: string }
  | { do: "startCooldown"; ms: number }
  | { do: "notify"; title: string; message: string }
  | { do: "badge"; text: string }
  | { do: "showCompletion" }
  | { do: "handoffConversation" }
  | { do: "reconcile" };

export interface ReduceResult {
  state: RunState;
  effects: Effect[];
}

interface ReduceContext {
  state: RunState;
  effects: Effect[];
  settings: Settings;
  now: number;
}

type UserEvent = Extract<
  MachineEvent,
  {
    type:
      | "USER_START"
      | "USER_UPDATE_DRAFT"
      | "USER_START_DEVELOPMENT"
      | "USER_PAUSE"
      | "USER_RESUME"
      | "USER_STOP"
      | "USER_NEW_PROJECT"
      | "USER_REPLY"
      | "USER_SET_AUTO_CONTINUE"
      | "USER_QUEUE_NEXT"
      | "USER_QUEUE_DRAFT_CLEARED"
      | "USER_REMOVE_QUEUE"
      | "USER_MOVE_QUEUE"
      | "USER_CLEAR_QUEUE"
      | "USER_RESOLVE_QUEUE";
  }
>;
type StartEvent = Extract<UserEvent, { type: "USER_START" }>;
type UserReplyEvent = Extract<UserEvent, { type: "USER_REPLY" }>;
type QueueEvent = Extract<UserEvent, { type: "USER_QUEUE_NEXT" }>;
type RemoveQueueEvent = Extract<UserEvent, { type: "USER_REMOVE_QUEUE" }>;
type MoveQueueEvent = Extract<UserEvent, { type: "USER_MOVE_QUEUE" }>;
type SendEvent = Extract<
  MachineEvent,
  {
    type:
      | "INSERT_OK"
      | "INSERT_FAIL"
      | "SEND_OK"
      | "SEND_FAIL"
      | "REPLY_EXPECTED"
      | "QUEUE_DELIVERY_CONFIRMED";
  }
>;
type StreamEvent = Extract<
  MachineEvent,
  {
    type:
      | "STREAM_STARTED"
      | "REPLY_COMPLETE"
      | "STREAM_STUCK"
      | "STREAM_INTERRUPTED"
      | "PERMISSION_REQUIRED";
  }
>;
type SystemEvent = Extract<
  MachineEvent,
  {
    type:
      | "COOLDOWN_ELAPSED"
      | "RECOVERY_CONTINUE"
      | "RECOVER_UNSUBMITTED_QUEUE"
      | "RESUME_RECHECK_FAILED"
      | "HANDOFF_READY"
      | "PAGE_SIGNAL"
      | "RESTORE_CHECKPOINT";
  }
>;

const MAX_LOG = 200;
const ACTIVE_STATUSES = new Set(["inserting", "sending", "streaming", "cooldown"]);
const USER_EVENTS = new Set<MachineEvent["type"]>([
  "USER_START",
  "USER_UPDATE_DRAFT",
  "USER_START_DEVELOPMENT",
  "USER_PAUSE",
  "USER_RESUME",
  "USER_STOP",
  "USER_NEW_PROJECT",
  "USER_REPLY",
  "USER_SET_AUTO_CONTINUE",
  "USER_QUEUE_NEXT",
  "USER_QUEUE_DRAFT_CLEARED",
  "USER_REMOVE_QUEUE",
  "USER_MOVE_QUEUE",
  "USER_CLEAR_QUEUE",
  "USER_RESOLVE_QUEUE",
]);
const SEND_EVENTS = new Set<MachineEvent["type"]>([
  "INSERT_OK",
  "INSERT_FAIL",
  "SEND_OK",
  "SEND_FAIL",
  "REPLY_EXPECTED",
  "QUEUE_DELIVERY_CONFIRMED",
]);
const STREAM_EVENTS = new Set<MachineEvent["type"]>([
  "STREAM_STARTED",
  "REPLY_COMPLETE",
  "STREAM_STUCK",
  "STREAM_INTERRUPTED",
  "PERMISSION_REQUIRED",
]);

export function newRunState(conversationId: string, now: number): RunState {
  return {
    v: 1,
    conversationId,
    phase: "idle",
    status: "idle",
    idea: "",
    repoMode: "new",
    repoName: "",
    autoContinueEnabled: true,
    autoSends: 0,
    nudges: 0,
    repliesSinceContract: 0,
    startedAt: now,
    updatedAt: now,
    log: [],
  };
}

export const ROLLOVER_PAUSE_REASON = "Conversation full — continuing automatically in a new chat.";

export function isAutomaticRolloverSource(state: RunState): boolean {
  return (
    state.handoffStarted === true &&
    state.status === "paused" &&
    state.pauseReason === ROLLOVER_PAUSE_REASON
  );
}

/** Carry durable project context into a new chat only after ChatGPT reports max length. */
export function prepareConversationHandoff(
  state: RunState,
  conversationId: string,
  now: number,
): RunState {
  const next: RunState = {
    ...state,
    conversationId,
    phase: state.phase === "plan_ready" || state.phase === "testing" ? "developing" : state.phase,
    status: "paused",
    autoContinueEnabled: true,
    autoSends: 0,
    nudges: 0,
    repliesSinceContract: 0,
    handoffPending: true,
    handoffReceipt: conversationId,
    lastLifecycleSignal: "conversation-handoff",
    updatedAt: now,
    log: [
      ...state.log,
      { at: now, kind: "info" as const, text: "Conversation full — continuing in a new chat" },
    ].slice(-MAX_LOG),
  };
  delete next.initialPlanPending;
  delete next.handoffStarted;
  delete next.cooldownUntil;
  delete next.replyBaselineAssistantKey;
  delete next.pendingQueueBaselineUserKey;
  delete next.pendingQueueReply;
  delete next.queuedDraftText;
  delete next.lastProcessedAssistantKey;
  delete next.pauseReason;
  delete next.errorCode;
  return next;
}

export function isActive(state: RunState): boolean {
  return ACTIVE_STATUSES.has(state.status);
}

export function autoContinueEnabled(_state: RunState): boolean {
  return true;
}

/** Ordered queued user messages, including migration from the legacy single-message slot. */
export function queuedMessages(state: RunState): string[] {
  if (state.queuedUserTexts?.length) return state.queuedUserTexts.filter((text) => text.trim());
  const legacy = state.queuedUserText?.trim();
  return legacy ? [legacy] : [];
}

function setQueuedMessages(state: RunState, messages: string[]): void {
  const clean = messages.map((text) => text.trim()).filter(Boolean);
  delete state.queuedUserText;
  if (clean.length > 0) state.queuedUserTexts = clean;
  else delete state.queuedUserTexts;
}

export function isWaitingForManualContinue(_state: RunState): boolean {
  return false;
}

/** Remaining delay for a persisted cooldown. Legacy cooldowns without a deadline resume now. */
export function cooldownRemainingMs(state: RunState, now = Date.now()): number {
  if (state.status !== "cooldown") return 0;
  return Math.max(0, (state.cooldownUntil ?? now) - now);
}

/** Pure orchestration reducer; event-domain handlers keep transition logic independently bounded. */
export function reduce(prev: RunState, event: MachineEvent, settings: Settings): ReduceResult {
  const now = Date.now();
  const ctx: ReduceContext = {
    state: { ...prev, updatedAt: now, log: [...prev.log] },
    effects: [],
    settings,
    now,
  };

  let accepted: boolean;
  if (isUserEvent(event)) accepted = reduceUserEvent(ctx, event);
  else if (isSendEvent(event)) accepted = reduceSendEvent(ctx, event);
  else if (isStreamEvent(event)) accepted = reduceStreamEvent(ctx, event);
  else accepted = reduceSystemEvent(ctx, event);

  if (!accepted) return { state: prev, effects: [] };
  if (ctx.state.status !== "cooldown") delete ctx.state.cooldownUntil;
  return { state: ctx.state, effects: ctx.effects };
}

function isUserEvent(event: MachineEvent): event is UserEvent {
  return USER_EVENTS.has(event.type);
}

function isSendEvent(event: MachineEvent): event is SendEvent {
  return SEND_EVENTS.has(event.type);
}

function isStreamEvent(event: MachineEvent): event is StreamEvent {
  return STREAM_EVENTS.has(event.type);
}

function note(ctx: ReduceContext, kind: ActivityEntry["kind"], text: string): void {
  ctx.state.log.push({ at: ctx.now, kind, text });
  if (ctx.state.log.length > MAX_LOG) {
    ctx.state.log.splice(0, ctx.state.log.length - MAX_LOG);
  }
}

function fail(ctx: ReduceContext, code: ErrorCode, message: string): void {
  ctx.state.status = "error";
  ctx.state.errorCode = code;
  ctx.state.pauseReason = message;
  note(ctx, "error", message);
  ctx.effects.push({ do: "badge", text: "!" });
  ctx.effects.push({ do: "notify", title: "Chat FreePT paused", message });
}

function reduceUserEvent(ctx: ReduceContext, event: UserEvent): boolean {
  switch (event.type) {
    case "USER_START":
      return startRun(ctx, event);
    case "USER_UPDATE_DRAFT":
      return updateDraft(ctx, event.idea, event.repoName);
    case "USER_START_DEVELOPMENT":
      return startDevelopment(ctx);
    case "USER_PAUSE":
      return pauseRun(ctx);
    case "USER_RESUME":
      return resumeRun(ctx, event);
    case "USER_STOP":
      return stopRun(ctx);
    case "USER_NEW_PROJECT":
      return newProject(ctx);
    case "USER_REPLY":
      return sendUserReply(ctx, event);
    case "USER_SET_AUTO_CONTINUE":
      return setAutoContinue(ctx, event.enabled);
    default:
      return reduceQueueEvent(ctx, event);
  }
}

function reduceQueueEvent(
  ctx: ReduceContext,
  event: Extract<UserEvent, { type: `USER_${string}QUEUE${string}` }>,
): boolean {
  switch (event.type) {
    case "USER_QUEUE_NEXT":
      return queueNextMessage(ctx, event);
    case "USER_QUEUE_DRAFT_CLEARED":
      return acknowledgeDraftClear(ctx.state, event.text);
    case "USER_REMOVE_QUEUE":
      return removeQueuedMessage(ctx, event);
    case "USER_MOVE_QUEUE":
      return moveQueuedMessage(ctx, event);
    case "USER_CLEAR_QUEUE":
      return clearQueuedMessages(ctx);
    case "USER_RESOLVE_QUEUE":
      return resolvePendingQueue(ctx, event.delivered);
  }
}

function updateDraft(ctx: ReduceContext, idea: string, repoName: string): boolean {
  if (ctx.state.status !== "idle") return false;
  const nextRepoName = ctx.state.repo ?? repoName;
  const nextRepoMode = ctx.state.repo || normalizeRepositoryInput(repoName) ? "existing" : "new";
  if (
    ctx.state.idea === idea &&
    ctx.state.repoName === nextRepoName &&
    ctx.state.repoMode === nextRepoMode
  ) {
    return false;
  }
  ctx.state.idea = idea;
  ctx.state.repoName = nextRepoName;
  ctx.state.repoMode = nextRepoMode;
  return true;
}

function startRun(ctx: ReduceContext, event: StartEvent): boolean {
  const state = ctx.state;
  if (state.status !== "idle" && state.phase !== "stopped" && state.phase !== "complete") {
    return false;
  }

  const requestedRepo = normalizeRepositoryInput(event.repoName);
  if (!state.repo && !requestedRepo) {
    fail(ctx, "repo-required", "Choose and lock a GitHub repository before planning.");
    return true;
  }
  if (state.repo && requestedRepo && requestedRepo.toLowerCase() !== state.repo.toLowerCase()) {
    fail(
      ctx,
      "repo-mismatch",
      `This conversation is locked to ${state.repo}. Start a new ChatGPT conversation to use ${requestedRepo}.`,
    );
    return true;
  }

  const lockedRepo = state.repo ?? requestedRepo;
  if (!lockedRepo) return false;
  state.repo = lockedRepo;
  state.repoMode = "existing";
  state.repoName = lockedRepo;
  state.phase = event.resumeExisting ? "developing" : "planning";
  state.status = "inserting";
  state.idea = event.idea;
  if (event.resumeExisting) state.resumeExisting = true;
  else delete state.resumeExisting;
  state.initialPlanPending = true;
  state.lastUserText = event.idea.trim();
  state.autoSends = 0;
  state.nudges = 0;
  state.repliesSinceContract = 0;
  state.startedAt = ctx.now;
  delete state.queuedUserText;
  delete state.queuedUserTexts;
  delete state.queuedDraftText;
  clearPendingQueue(state);
  delete state.lastLifecycleSignal;
  delete state.errorCode;
  delete state.pauseReason;
  note(ctx, "info", event.resumeExisting ? "Existing conversation attached" : "Planning started");
  ctx.effects.push({ do: "insertAndSend", kind: "plan" }, { do: "badge", text: "RUN" });
  return true;
}

function startDevelopment(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (state.phase !== "plan_ready") return false;
  if (!state.repo) {
    fail(ctx, "repo-required", "This conversation has no locked GitHub repository.");
    return true;
  }
  state.phase = "developing";
  state.status = "inserting";
  state.autoSends = 0;
  state.nudges = 0;
  note(ctx, "info", "Development started");
  ctx.effects.push({ do: "insertAndSend", kind: "develop" }, { do: "badge", text: "RUN" });
  return true;
}

function pauseRun(ctx: ReduceContext): boolean {
  const state = ctx.state;
  const interrupted = state.lastLifecycleSignal === "generation-interrupted";
  if (state.status === "paused" && !interrupted && !isAutomaticRolloverSource(state)) {
    return false;
  }
  if (state.status === "inserting") restorePendingQueue(state);
  if (interrupted) delete state.lastLifecycleSignal;
  state.status = "paused";
  state.pauseReason = "Paused by you";
  note(ctx, "info", "Paused");
  ctx.effects.push({ do: "badge", text: "II" });
  return true;
}

function resumeRun(
  ctx: ReduceContext,
  event: Extract<UserEvent, { type: "USER_RESUME" }>,
): boolean {
  const state = ctx.state;
  if (!canResumeRun(state)) return false;
  if (resumeDeferredReply(ctx)) return true;
  if (event.resumeMode === "attach") return attachNativeReply(ctx, event);
  if (event.resumeMode === "handoff") {
    state.handoffPending = true;
    return startConversationHandoff(ctx);
  }
  if (state.initialPlanPending) return resumeInitialPlan(ctx, event.resumeMode);
  if (event.resumeMode === "wait" && state.status === "awaiting_user") {
    state.pauseReason = "No new reply detected. Send your answer in chat, then resume.";
    note(ctx, "info", state.pauseReason);
    return true;
  }
  const text = event.lastUserText?.trim();
  if (text) state.lastUserText = text;
  if (state.phase === "testing") state.phase = "developing";
  delete state.pauseReason;
  delete state.errorCode;

  if (event.resumeMode === "wait") return reconcileResumedRun(ctx);
  if (resumeCheckpoint(ctx, event.resumeMode)) return true;
  if (event.resumeMode === "recover" && isContinuablePhase(state)) {
    state.nudges = 1;
    state.status = "inserting";
    note(ctx, "info", "Resumed — requesting a fresh verified status");
    ctx.effects.push({ do: "insertAndSend", kind: "nudge" }, { do: "badge", text: "RUN" });
    return true;
  }
  return reconcileResumedRun(ctx);
}

function attachNativeReply(
  ctx: ReduceContext,
  event: Extract<UserEvent, { type: "USER_RESUME" }>,
): boolean {
  const state = ctx.state;
  const text = event.lastUserText?.trim();
  if (text) state.lastUserText = text;
  if (event.baselineAssistantKey) state.replyBaselineAssistantKey = event.baselineAssistantKey;
  if (state.phase === "testing") state.phase = "developing";
  delete state.initialPlanPending;
  delete state.pauseReason;
  delete state.errorCode;
  if (state.handoffPending) state.handoffPending = false;
  state.lastLifecycleSignal = "generation-start";
  return reconcileResumedRun(ctx);
}

function resumeCheckpoint(
  ctx: ReduceContext,
  mode: Extract<UserEvent, { type: "USER_RESUME" }>["resumeMode"],
): boolean {
  const state = ctx.state;
  if (mode === "continue" && isContinuablePhase(state)) {
    state.lastLifecycleSignal = "checkpoint-resumed";
    note(ctx, "info", "Resumed from the completed checkpoint");
    handleContinue(ctx);
    return true;
  }

  if (isRestoredCheckpoint(state) && isContinuablePhase(state)) {
    state.lastLifecycleSignal = "checkpoint-resumed";
    handleContinue(ctx);
    return true;
  }

  if (isNativeInterruption(state) && isContinuablePhase(state)) {
    state.lastLifecycleSignal = "interruption-resumed";
    note(ctx, "info", "Resumed — continuing after interruption");
    handleContinue(ctx);
    return true;
  }

  return false;
}

function reconcileResumedRun(ctx: ReduceContext): boolean {
  ctx.state.status = "streaming";
  note(ctx, "info", "Resumed — re-checking conversation state");
  ctx.effects.push({ do: "reconcile" }, { do: "badge", text: "RUN" });
  return true;
}

function resumeInitialPlan(
  ctx: ReduceContext,
  mode: Extract<UserEvent, { type: "USER_RESUME" }>["resumeMode"],
): boolean {
  const state = ctx.state;
  if (mode === "wait" || !isContinuablePhase(state)) return false;
  state.status = "inserting";
  state.lastUserText = state.idea.trim();
  delete state.pauseReason;
  delete state.errorCode;
  note(ctx, "info", "Retrying the saved initial planning prompt");
  ctx.effects.push({ do: "insertAndSend", kind: "plan" }, { do: "badge", text: "RUN" });
  return true;
}

function canResumeRun(state: RunState): boolean {
  return (
    !state.pendingQueuedUserText &&
    (state.status === "paused" || state.status === "error" || state.status === "awaiting_user")
  );
}

function resumeDeferredReply(ctx: ReduceContext): boolean {
  const reply = ctx.state.pendingQueueReply;
  if (!reply) return false;
  delete ctx.state.pendingQueueReply;
  delete ctx.state.pauseReason;
  delete ctx.state.errorCode;
  ctx.state.status = "streaming";
  return completeReply(ctx, { type: "REPLY_COMPLETE", ...reply });
}

function isRestoredCheckpoint(state: RunState): boolean {
  return (
    state.lastLifecycleSignal === "checkpoint-restored" ||
    state.lastLifecycleSignal === "checkpoint-resumed" ||
    state.lastLifecycleSignal === "queue-delivery-resolved"
  );
}

function resetRun(ctx: ReduceContext, logText: string): void {
  const lockedRepo = ctx.state.repo;
  const reset = newRunState(ctx.state.conversationId, ctx.now);
  reset.autoContinueEnabled = true;
  if (lockedRepo) {
    reset.repo = lockedRepo;
    reset.repoMode = "existing";
    reset.repoName = lockedRepo;
  }
  reset.log = [{ at: ctx.now, kind: "info", text: logText }];
  ctx.state = reset;
}

function stopRun(ctx: ReduceContext): boolean {
  resetRun(ctx, "Stopped and reset");
  ctx.effects.push({ do: "badge", text: "" });
  return true;
}

function newProject(ctx: ReduceContext): boolean {
  resetRun(ctx, "Ready for a new project");
  ctx.effects.push({ do: "badge", text: "" });
  return true;
}

function sendUserReply(ctx: ReduceContext, event: UserReplyEvent): boolean {
  const state = ctx.state;
  if (state.pendingQueuedUserText) return false;
  if (state.status !== "awaiting_user" && state.status !== "paused" && state.status !== "error") {
    return false;
  }
  if (state.phase === "testing") state.phase = "developing";
  state.status = "inserting";
  state.nudges = 0;
  state.lastUserText = event.text.trim();
  delete state.initialPlanPending;
  delete state.pauseReason;
  delete state.errorCode;
  note(ctx, "send", "Sending your reply");
  ctx.effects.push(
    { do: "insertAndSend", kind: "user_text", text: event.text },
    { do: "badge", text: "RUN" },
  );
  return true;
}

function setAutoContinue(ctx: ReduceContext, _enabled: boolean): boolean {
  if (ctx.state.autoContinueEnabled === true) return false;
  ctx.state.autoContinueEnabled = true;
  note(ctx, "info", "Continuous mode enabled");
  if (
    ctx.state.status === "awaiting_user" &&
    ctx.state.lastMarker?.status === "CONTINUE" &&
    isContinuablePhase(ctx.state)
  ) {
    delete ctx.state.pauseReason;
    handleContinue(ctx);
  }
  return true;
}

function queueNextMessage(ctx: ReduceContext, event: QueueEvent): boolean {
  const text = event.text.trim();
  if (!text || !isContinuablePhase(ctx.state)) return false;
  // A repeated native draft transfer must persist the same receipt, not append again.
  if (event.nativeDraft && ctx.state.queuedDraftText === text) return true;
  if (event.nativeDraft) ctx.state.queuedDraftText = text;
  setQueuedMessages(ctx.state, [...queuedMessages(ctx.state), text]);
  note(ctx, "info", "Queued user message");

  if (ctx.state.status === "awaiting_user" && ctx.state.lastMarker?.status === "CONTINUE") {
    delete ctx.state.pauseReason;
    scheduleContinuation(ctx);
  }
  return true;
}

function acknowledgeDraftClear(state: RunState, text: string): boolean {
  if (!state.queuedDraftText || state.queuedDraftText !== text.trim()) return false;
  delete state.queuedDraftText;
  return true;
}

function removeQueuedMessage(ctx: ReduceContext, event: RemoveQueueEvent): boolean {
  const queue = queuedMessages(ctx.state);
  if (!Number.isInteger(event.index) || event.index < 0 || event.index >= queue.length) {
    return false;
  }
  const [removed] = queue.splice(event.index, 1);
  if (removed && !queue.includes(removed)) acknowledgeDraftClear(ctx.state, removed);
  setQueuedMessages(ctx.state, queue);
  note(ctx, "info", "Removed queued user message");
  return true;
}

function moveQueuedMessage(ctx: ReduceContext, event: MoveQueueEvent): boolean {
  const queue = queuedMessages(ctx.state);
  const target = event.index + event.direction;
  if (
    !Number.isInteger(event.index) ||
    event.index < 0 ||
    event.index >= queue.length ||
    target < 0 ||
    target >= queue.length
  ) {
    return false;
  }
  const [message] = queue.splice(event.index, 1);
  if (!message) return false;
  queue.splice(target, 0, message);
  setQueuedMessages(ctx.state, queue);
  note(ctx, "info", "Reordered queued user messages");
  return true;
}

function clearQueuedMessages(ctx: ReduceContext): boolean {
  if (queuedMessages(ctx.state).length === 0) return false;
  const receipt = ctx.state.queuedDraftText;
  if (receipt && queuedMessages(ctx.state).includes(receipt)) {
    acknowledgeDraftClear(ctx.state, receipt);
  }
  setQueuedMessages(ctx.state, []);
  note(ctx, "info", "Cleared queued user messages");
  return true;
}

function restorePendingQueue(state: RunState): void {
  if (!state.pendingQueuedUserText) return;
  setQueuedMessages(state, [state.pendingQueuedUserText, ...queuedMessages(state)]);
  clearPendingQueue(state);
}

function clearPendingQueue(state: RunState): void {
  acknowledgeQueue(state);
  delete state.pendingQueueReply;
}

export function canResolvePendingQueue(state: RunState): boolean {
  return Boolean(
    state.pendingQueuedUserText && (state.status === "paused" || state.status === "error"),
  );
}

function resolvePendingQueue(ctx: ReduceContext, delivered: boolean): boolean {
  if (!canResolvePendingQueue(ctx.state)) return false;
  if (delivered) acknowledgeQueue(ctx.state);
  else restorePendingQueue(ctx.state);
  ctx.state.status = "paused";
  ctx.state.lastLifecycleSignal = "queue-delivery-resolved";
  ctx.state.pauseReason = "Queue delivery resolved. Resume when ready.";
  delete ctx.state.errorCode;
  note(ctx, "info", delivered ? "Delivery confirmed by you" : "Message returned to queue by you");
  return true;
}

function acknowledgeQueue(state: RunState): void {
  delete state.pendingQueuedUserText;
  delete state.pendingQueueBaselineUserKey;
}

function acceptQueueDelivery(ctx: ReduceContext): void {
  const state = ctx.state;
  acknowledgeQueue(state);
  if (state.status === "error" && state.errorCode === "send-failed") {
    if (resumeDeferredReply(ctx)) return;
    delete state.pauseReason;
    delete state.errorCode;
    state.status = "streaming";
    ctx.effects.push({ do: "reconcile" });
  }
}

function confirmSend(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (state.status !== "sending" && !state.pendingQueuedUserText) return false;
  acceptQueueDelivery(ctx);
  if (state.status === "sending") state.status = "streaming";
  return true;
}

function confirmQueueDelivery(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (!state.pendingQueuedUserText || !state.pendingQueueBaselineUserKey) return false;
  note(ctx, "info", "Queued message delivery verified in chat");
  acceptQueueDelivery(ctx);
  return true;
}

function reduceSendEvent(ctx: ReduceContext, event: SendEvent): boolean {
  switch (event.type) {
    case "INSERT_OK":
      if (ctx.state.status !== "inserting") return false;
      ctx.state.status = "sending";
      delete ctx.state.initialPlanPending;
      recordReplyBaseline(ctx.state, event);
      return true;
    case "INSERT_FAIL":
      if (event.retryInitialPlan) ctx.state.initialPlanPending = true;
      restorePendingQueue(ctx.state);
      fail(ctx, "composer-insert-failed", `Could not write into the composer: ${event.detail}`);
      return true;
    case "SEND_OK":
      return confirmSend(ctx);
    case "QUEUE_DELIVERY_CONFIRMED":
      return confirmQueueDelivery(ctx);
    case "SEND_FAIL":
      fail(ctx, "send-failed", `Could not send the message: ${event.detail}`);
      return true;
    case "REPLY_EXPECTED":
      if (ctx.state.status !== "sending") return false;
      recordReplyBaseline(ctx.state, event);
      return true;
  }
}

function recordReplyBaseline(
  state: RunState,
  event: { baselineAssistantKey?: string; baselineUserKey?: string },
): void {
  if (state.pendingQueuedUserText && event.baselineUserKey) {
    state.pendingQueueBaselineUserKey = event.baselineUserKey;
  }
  if (event.baselineAssistantKey) {
    state.replyBaselineAssistantKey = event.baselineAssistantKey;
  } else {
    delete state.replyBaselineAssistantKey;
  }
}

function reduceStreamEvent(ctx: ReduceContext, event: StreamEvent): boolean {
  switch (event.type) {
    case "STREAM_STARTED":
      return startStream(ctx);
    case "REPLY_COMPLETE":
      return completeReply(ctx, event);
    case "STREAM_INTERRUPTED":
      return interruptStream(ctx, event.reason);
    case "PERMISSION_REQUIRED":
      return requirePermission(ctx);
    case "STREAM_STUCK":
      ctx.state.lastLifecycleSignal = "stream-stuck";
      fail(
        ctx,
        "stream-stuck",
        `ChatGPT has been generating for over ${ctx.settings.maxStreamMinutes} minutes — check the tab.`,
      );
      return true;
  }
}

function isNativeInterruption(state: RunState): boolean {
  return (
    state.lastLifecycleSignal === "generation-interrupted" ||
    state.lastLifecycleSignal === "permission-required"
  );
}

function startStream(ctx: ReduceContext): boolean {
  if (ctx.state.status === "idle") return false;
  if (ctx.state.status === "paused" && !isNativeInterruption(ctx.state)) return false;
  if (ctx.state.phase === "testing") ctx.state.phase = "developing";
  ctx.state.status = "streaming";
  ctx.state.lastLifecycleSignal = "generation-start";
  delete ctx.state.initialPlanPending;
  delete ctx.state.pauseReason;
  delete ctx.state.errorCode;
  return true;
}

function completeReply(
  ctx: ReduceContext,
  event: Extract<StreamEvent, { type: "REPLY_COMPLETE" }>,
): boolean {
  if (!canConsumeReply(ctx.state, event.marker)) return false;
  if (isDuplicateReply(ctx.state, event.assistantKey)) return false;
  if (ctx.state.pendingQueuedUserText) {
    ctx.state.pendingQueueReply = {
      marker: event.marker,
      text: event.text,
      ...(event.assistantKey ? { assistantKey: event.assistantKey } : {}),
    };
    fail(ctx, "send-failed", "Queued message delivery is unconfirmed; review the message queue.");
    return true;
  }

  if (event.assistantKey) ctx.state.lastProcessedAssistantKey = event.assistantKey;
  delete ctx.state.replyBaselineAssistantKey;
  delete ctx.state.initialPlanPending;
  ctx.state.lastLifecycleSignal = "generation-complete";
  ctx.state.repliesSinceContract += 1;
  handleReply(ctx, event.marker, event.text);
  return true;
}

function canConsumeReply(state: RunState, marker: Marker | null): boolean {
  return (
    state.status === "streaming" ||
    state.status === "sending" ||
    (state.status === "awaiting_user" &&
      marker !== null &&
      (isContinuablePhase(state) || state.phase === "testing"))
  );
}

function isDuplicateReply(state: RunState, assistantKey: string | undefined): boolean {
  return Boolean(
    assistantKey &&
    (assistantKey === state.lastProcessedAssistantKey ||
      assistantKey === state.replyBaselineAssistantKey),
  );
}

function requirePermission(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (!isActive(state) && !(state.status === "paused" && isNativeInterruption(state))) {
    return false;
  }
  if (state.lastLifecycleSignal === "permission-required") return false;
  if (state.status === "inserting") restorePendingQueue(state);
  state.status = "paused";
  state.lastLifecycleSignal = "permission-required";
  state.pauseReason = "GitHub permission requires your approval in ChatGPT.";
  note(ctx, "info", state.pauseReason);
  ctx.effects.push(
    { do: "badge", text: "?" },
    { do: "notify", title: "Chat FreePT paused", message: state.pauseReason },
  );
  return true;
}

function interruptStream(ctx: ReduceContext, reason?: string): boolean {
  if (
    ctx.state.status === "idle" ||
    ctx.state.status === "paused" ||
    ctx.state.status === "complete"
  ) {
    return false;
  }
  ctx.state.status = "paused";
  ctx.state.lastLifecycleSignal = "generation-interrupted";
  ctx.state.pauseReason = reason ?? "Generation stopped in ChatGPT";
  note(ctx, "info", "Generation interrupted — automation paused");
  ctx.effects.push({ do: "badge", text: "II" });
  return true;
}

function reduceSystemEvent(ctx: ReduceContext, event: SystemEvent): boolean {
  switch (event.type) {
    case "COOLDOWN_ELAPSED":
      return finishCooldown(ctx);
    case "RECOVERY_CONTINUE":
      return recoverInterruptedRun(ctx);
    case "RECOVER_UNSUBMITTED_QUEUE":
      return recoverUnsubmittedQueue(ctx);
    case "RESUME_RECHECK_FAILED":
      return restoreWaitingCheckpoint(ctx);
    case "HANDOFF_READY":
      return startConversationHandoff(ctx);
    case "RESTORE_CHECKPOINT":
      return restoreCheckpoint(ctx, event.marker, event.assistantKey);
    case "PAGE_SIGNAL":
      return handleSystemPageSignal(ctx, event.signal);
  }
}

function restoreWaitingCheckpoint(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (state.status !== "streaming" || state.lastLifecycleSignal !== "generation-complete") {
    return false;
  }
  if (state.lastMarker?.status !== "NEEDS_INPUT" && state.lastMarker?.status !== "TESTING") {
    return false;
  }
  if (state.lastMarker.status === "TESTING") state.phase = "testing";
  state.status = "awaiting_user";
  state.pauseReason = "No new reply detected. Reply in chat or resume from the checkpoint.";
  note(ctx, "info", state.pauseReason);
  ctx.effects.push({ do: "badge", text: "?" });
  return true;
}

const RESTORABLE_PHASES = new Set<string>(["planning", "developing", "testing", "complete"]);

function restoreCheckpoint(ctx: ReduceContext, marker: Marker, key: string): boolean {
  const state = ctx.state;
  if (state.status !== "idle" || state.repo || state.idea) return false;
  const repo = normalizeRepositoryInput(marker.repo ?? "");
  const phase = marker.phase?.toLowerCase().replaceAll(" ", "_");
  if (!repo || marker.version !== 1 || !marker.item || !marker.note) return false;
  if (
    state.repoName &&
    normalizeRepositoryInput(state.repoName)?.toLowerCase() !== repo.toLowerCase()
  ) {
    return false;
  }
  if (!phase || !RESTORABLE_PHASES.has(phase)) return false;

  state.repo = repo;
  state.repoName = repo;
  state.repoMode = "existing";
  state.phase = phase as RunState["phase"];
  state.lastMarker = marker;
  state.lastProcessedAssistantKey = key;
  state.lastLifecycleSignal = "checkpoint-restored";
  state.status = "paused";
  state.pauseReason = "Existing project detected. Resume to continue from its checkpoint.";
  restoreTerminalCheckpoint(state, marker);
  note(ctx, "marker", marker.raw);
  return true;
}

function restoreTerminalCheckpoint(state: RunState, marker: Marker): void {
  switch (marker.status) {
    case "TESTING":
      state.phase = "testing";
      state.status = "awaiting_user";
      state.pauseReason = marker.note ?? "Ready for testing";
      break;
    case "NEEDS_INPUT":
    case "ERROR":
      state.status = "awaiting_user";
      state.pauseReason = marker.note ?? "Waiting for input";
      break;
    case "COMPLETE":
      state.phase = "complete";
      state.status = "complete";
      delete state.pauseReason;
      break;
    case "PLAN_READY":
      state.phase = "developing";
      break;
  }
}

function handleSystemPageSignal(ctx: ReduceContext, signal: PageSignal): boolean {
  const interruptedFullChat =
    signal === "conversation-full" &&
    ctx.state.status === "paused" &&
    ctx.state.lastLifecycleSignal === "generation-interrupted" &&
    isContinuablePhase(ctx.state);
  if (!isActive(ctx.state) && ctx.state.status !== "awaiting_user" && !interruptedFullChat) {
    return false;
  }
  if (signal === "conversation-full" && ctx.state.handoffStarted) return false;
  ctx.state.lastLifecycleSignal = `page:${signal}`;
  handlePageSignal(ctx, signal);
  return true;
}

function startConversationHandoff(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (!state.handoffPending || !state.repo || !isContinuablePhase(state)) return false;
  state.handoffPending = false;
  delete state.initialPlanPending;
  state.status = "inserting";
  state.autoContinueEnabled = true;
  state.lastLifecycleSignal = "conversation-handoff-started";
  delete state.pauseReason;
  delete state.errorCode;
  note(ctx, "send", "Continuing project in the new conversation");
  ctx.effects.push({ do: "insertAndSend", kind: "handoff" }, { do: "badge", text: "RUN" });
  return true;
}

function recoverInterruptedRun(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (
    state.status !== "streaming" ||
    state.lastLifecycleSignal !== "generation-interrupted" ||
    !isContinuablePhase(state)
  ) {
    return false;
  }

  state.lastLifecycleSignal = "interruption-recovered";
  note(ctx, "info", "Recovered interrupted run after reload");
  handleContinue(ctx);
  return true;
}

function recoverUnsubmittedQueue(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (state.status !== "inserting" || !state.pendingQueuedUserText) return false;
  restorePendingQueue(state);
  note(ctx, "info", "Restored an unsubmitted queued message after reload");
  handleContinue(ctx);
  return true;
}

function finishCooldown(ctx: ReduceContext): boolean {
  const state = ctx.state;
  if (state.status !== "cooldown") return false;
  if (state.pendingQueuedUserText) {
    fail(ctx, "send-failed", "Previous queued message delivery is unconfirmed; check the chat.");
    return true;
  }

  const queue = queuedMessages(state);
  const nextQueued = queue.shift();
  if (nextQueued) {
    setQueuedMessages(state, queue);
    state.pendingQueuedUserText = nextQueued;
    state.status = "inserting";
    state.lastUserText = nextQueued;
    note(ctx, "send", "Sending queued user message");
    ctx.effects.push({ do: "insertAndSend", kind: "queued_user_text", text: nextQueued });
    return true;
  }

  state.status = "inserting";
  state.autoSends += 1;
  const refresh = state.repliesSinceContract >= ctx.settings.contractRefreshEvery;
  if (refresh) state.repliesSinceContract = 0;
  note(ctx, "send", refresh ? "Auto-continue (with contract refresh)" : "Auto-continue");
  ctx.effects.push({ do: "insertAndSend", kind: refresh ? "contract_refresh" : "continue" });
  return true;
}

function handlePageSignal(ctx: ReduceContext, signal: PageSignal): void {
  switch (signal) {
    case "rate-limit":
      fail(ctx, "rate-limited", "ChatGPT reported a usage limit. Resume when it lifts.");
      return;
    case "logged-out":
      fail(ctx, "logged-out", "You appear to be logged out of ChatGPT.");
      return;
    case "network-error":
      fail(ctx, "network-error", "ChatGPT hit an error mid-reply. Use Regenerate, then Resume.");
      return;
    case "conversation-full":
      if (!ctx.state.repo || !isContinuablePhase(ctx.state)) {
        fail(ctx, "conversation-full", "This conversation reached its maximum length.");
        return;
      }
      if (ctx.state.status === "inserting") restorePendingQueue(ctx.state);
      if (ctx.state.pendingQueuedUserText) {
        fail(ctx, "send-failed", "Resolve pending queue delivery before continuing in a new chat.");
        return;
      }
      ctx.state.status = "paused";
      ctx.state.handoffStarted = true;
      ctx.state.pauseReason = ROLLOVER_PAUSE_REASON;
      note(ctx, "info", "Conversation full — starting automatic handoff");
      ctx.effects.push({ do: "handoffConversation" }, { do: "badge", text: "RUN" });
      return;
  }
}

function handleReply(ctx: ReduceContext, marker: Marker | null, text: string): void {
  const state = ctx.state;
  if (!marker) {
    if (state.phase !== "planning" && state.phase !== "developing") {
      state.status = "awaiting_user";
      return;
    }
    if (state.nudges === 0) {
      state.nudges = 1;
      state.status = "inserting";
      note(ctx, "warn", "Reply had no status marker — sending recovery nudge");
      ctx.effects.push({ do: "insertAndSend", kind: "nudge" });
    } else {
      fail(ctx, "marker-missing", "ChatGPT stopped emitting the status marker.");
    }
    return;
  }

  state.nudges = 0;
  state.lastMarker = marker;
  if (!validateMarkerRepository(ctx, marker)) return;
  note(ctx, "marker", marker.raw);
  handleMarker(ctx, marker, text);
}

function validateMarkerRepository(ctx: ReduceContext, marker: Marker): boolean {
  if (!ctx.state.repo) {
    fail(ctx, "repo-required", "This conversation has no locked GitHub repository.");
    return false;
  }
  if (!marker.repo) return true;

  const reported = normalizeRepositoryInput(marker.repo);
  if (!reported || reported.toLowerCase() !== ctx.state.repo.toLowerCase()) {
    fail(
      ctx,
      "repo-mismatch",
      `ChatGPT reported repository ${marker.repo}, but this conversation is locked to ${ctx.state.repo}. Start a new ChatGPT conversation to switch repositories.`,
    );
    return false;
  }
  return true;
}

function handleMarker(ctx: ReduceContext, marker: Marker, text: string): void {
  switch (marker.status) {
    case "CONTINUE":
      handleContinue(ctx);
      return;
    case "NEEDS_INPUT":
    case "ERROR":
      waitForHumanInput(ctx, marker);
      return;
    case "PLAN_READY":
      startPlannedDevelopment(ctx, marker, text);
      return;
    case "TESTING":
      waitForTesting(ctx, marker);
      return;
    case "COMPLETE":
      completeProject(ctx);
  }
}

function waitForHumanInput(ctx: ReduceContext, marker: Marker): void {
  ctx.state.status = "awaiting_user";
  ctx.state.pauseReason = marker.note ?? "ChatGPT needs your input.";
  ctx.effects.push(
    { do: "badge", text: "?" },
    {
      do: "notify",
      title: "Chat FreePT needs you",
      message: marker.note ?? "ChatGPT is waiting for your input.",
    },
  );
}

function startPlannedDevelopment(ctx: ReduceContext, marker: Marker, text: string): void {
  const state = ctx.state;
  state.planSummary = marker.note ?? excerpt(text);
  state.phase = "developing";
  state.status = "inserting";
  state.autoSends = 0;
  state.nudges = 0;
  note(ctx, "info", "Plan ready — starting development automatically");
  ctx.effects.push({ do: "insertAndSend", kind: "develop" }, { do: "badge", text: "RUN" });
}

function waitForTesting(ctx: ReduceContext, marker: Marker): void {
  ctx.state.phase = "testing";
  ctx.state.status = "awaiting_user";
  ctx.state.pauseReason = marker.note ?? "The project is ready for your testing.";
  ctx.effects.push(
    { do: "badge", text: "TEST" },
    {
      do: "notify",
      title: "Chat FreePT is ready for testing",
      message: marker.note ?? "The project is ready for your validation.",
    },
  );
}

function completeProject(ctx: ReduceContext): void {
  ctx.state.phase = "complete";
  ctx.state.status = "complete";
  ctx.effects.push(
    { do: "badge", text: "DONE" },
    { do: "showCompletion" },
    {
      do: "notify",
      title: "Development complete",
      message: ctx.state.repo
        ? `ChatGPT reports ${ctx.state.repo} is done.`
        : "ChatGPT reports the project is done.",
    },
  );
}

function handleContinue(ctx: ReduceContext): void {
  const state = ctx.state;
  if (state.phase === "plan_ready") state.phase = "planning";
  if (state.phase === "testing") state.phase = "developing";
  if (!isContinuablePhase(state)) {
    state.status = "awaiting_user";
    return;
  }
  if (queuedMessages(state).length > 0) {
    scheduleContinuation(ctx);
    return;
  }
  scheduleContinuation(ctx);
}

function isContinuablePhase(state: RunState): boolean {
  return state.phase === "planning" || state.phase === "developing";
}

function scheduleContinuation(ctx: ReduceContext): void {
  ctx.state.status = "cooldown";
  ctx.state.cooldownUntil = ctx.now + ctx.settings.sendDelayMs;
  ctx.effects.push(
    { do: "startCooldown", ms: ctx.settings.sendDelayMs },
    { do: "badge", text: "RUN" },
  );
}

function excerpt(text: string): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length > 400 ? `${clean.slice(0, 400)}…` : clean;
}
