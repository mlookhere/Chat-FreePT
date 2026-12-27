import { log } from "../common/log";
import { parseMarker } from "../common/marker";
import {
  buildContinuePrompt,
  buildDevelopPrompt,
  buildHandoffPrompt,
  buildNudgePrompt,
  buildPlanPrompt,
  buildUserReply,
} from "../common/prompts";
import type { Effect, MachineEvent, PromptKind } from "../common/state-machine";
import { cooldownRemainingMs, isActive, reduce } from "../common/state-machine";
import { saveRun } from "../common/storage";
import type { BgRequest, RunState, Settings } from "../common/types";
import { subscribeChatState, type ChatStateEvent } from "./chat-state";
import {
  captureNativeDraft,
  clearNativeDraft,
  clickSend,
  composerIsEmpty,
  composerMatchesPrompt,
  insertPrompt,
  type NativeDraft,
  type PromptFormatting,
} from "./composer";
import type { ControllerDiagnosticEvent } from "./diagnostics";
import { isExtensionContextInvalidated } from "./extension-context";
import { scanPageSignals } from "./page-signals";
import { healthCheck, queryGuideTarget } from "./selectors";
import { StreamWatcher } from "./stream-watch";
import {
  completedCheckpoint,
  lastAssistantMessage,
  lastBoundUserMessage,
  lastMessageRole,
  lastUserMessageText,
  latestRepository,
  toolCallIndicatorVisible,
  type AssistantMessage,
} from "./transcript";

// StreamWatcher is the fast path; this heartbeat only repairs missed runtime transitions.
const RUNTIME_CHECK_MS = 2000;
const COMPOSER_BUSY_RETRIES = 3;
const COMPOSER_BUSY_WAIT_MS = 5000;
const COMPOSER_RESTORE_RETRIES = 10;
const COMPOSER_RESTORE_WAIT_MS = 500;
const INTERRUPTED_RECOVERY_MS = 2500;

export class RunController {
  state: RunState;
  readonly settings: Settings;
  private readonly watcher: StreamWatcher;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private runtimeTimer: ReturnType<typeof setInterval> | undefined;
  private networkSettleTimer: ReturnType<typeof setTimeout> | undefined;
  private reloadRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private networkCompletedCurrentTurn = false;
  private networkActive = false;
  private networkCompletionHint = false;
  private networkRequestId: string | undefined;
  private readonly unsubscribeChatState: () => void;
  private lastSignal: string | null = null;
  private observedAssistantKey: string | undefined;
  private observedAssistantText = "";
  private observedAssistantSince = 0;
  private readonly onChange: (state: RunState) => void;
  private readonly onShowCompletion: () => void;
  private readonly onConversationHandoff: (state: RunState) => void | Promise<void>;
  private readonly onContextInvalidated: () => void;
  private readonly onDiagnosticEvent: (event: ControllerDiagnosticEvent) => void;
  private readonly withComposerAccess: (task: () => Promise<void>) => Promise<void>;
  private readonly saveSnapshot: (state: RunState) => Promise<void>;
  private readonly authorizeSend: () => Promise<boolean>;
  private persistQueue: Promise<boolean> = Promise.resolve(true);
  private disposed = false;
  private submissionEpoch = 0;

  constructor(
    initial: RunState,
    settings: Settings,
    hooks: {
      onChange: (state: RunState) => void;
      onShowCompletion: () => void;
      onConversationHandoff?: (state: RunState) => void | Promise<void>;
      onContextInvalidated?: () => void;
      onDiagnosticEvent?: (event: ControllerDiagnosticEvent) => void;
      withComposerAccess?: (task: () => Promise<void>) => Promise<void>;
      saveSnapshot?: (state: RunState) => Promise<void>;
      authorizeSend?: () => Promise<boolean>;
    },
  ) {
    this.state = initial;
    this.settings = settings;
    this.onChange = hooks.onChange;
    this.onShowCompletion = hooks.onShowCompletion;
    this.onConversationHandoff = hooks.onConversationHandoff ?? (() => undefined);
    this.onContextInvalidated = hooks.onContextInvalidated ?? (() => undefined);
    this.onDiagnosticEvent = hooks.onDiagnosticEvent ?? (() => undefined);
    this.withComposerAccess = hooks.withComposerAccess ?? (async (task) => task());
    this.saveSnapshot = hooks.saveSnapshot ?? saveRun;
    this.authorizeSend = hooks.authorizeSend ?? (async () => true);
    this.watcher = new StreamWatcher(
      {
        onStart: () => {
          this.onDiagnosticEvent({ kind: "watcher", detail: { event: "start" } });
          if (this.isNewNativeUserTurn() || this.isInsertionOvertaken()) {
            this.onGenerationStart();
          } else if (this.isReplyInProgress()) {
            this.dispatch({ type: "STREAM_STARTED" });
          }
        },
        onComplete: (text) => {
          if (this.detectMaxLength()) return;
          this.onDiagnosticEvent({
            kind: "watcher",
            detail: { event: "complete", textLength: text.length },
          });
          if (!this.networkCompletedCurrentTurn) this.consumeCompletedReply(text);
        },
        onStuck: () => {
          if (this.detectMaxLength()) return;
          this.onDiagnosticEvent({ kind: "watcher", detail: { event: "stuck" } });
          if (this.state.status === "streaming") this.dispatch({ type: "STREAM_STUCK" });
        },
      },
      settings,
    );
    this.watcher.start();
    this.unsubscribeChatState = subscribeChatState((event) => this.onChatState(event));
    document.addEventListener("visibilitychange", this.onVisibilityResume);
    window.addEventListener("pageshow", this.onPageShow);
    this.runtimeTimer = setInterval(() => this.checkRuntime(), RUNTIME_CHECK_MS);
    this.dispatch({ type: "RECOVER_UNSUBMITTED_QUEUE" });
    if (this.state.status === "inserting" && this.state.initialPlanPending) {
      this.dispatch({ type: "USER_PAUSE" });
    }
    this.repairCooldown();
    this.scheduleInterruptedRecovery();
  }

  dispose(): void {
    this.disposed = true;
    document.removeEventListener("visibilitychange", this.onVisibilityResume);
    window.removeEventListener("pageshow", this.onPageShow);
    this.watcher.stop();
    this.unsubscribeChatState();
    this.clearNetworkSettleTimer();
    this.clearReloadRecoveryTimer();
    this.clearCooldownTimer();
    if (this.runtimeTimer !== undefined) clearInterval(this.runtimeTimer);
    this.runtimeTimer = undefined;
  }

  /** A brand-new chat gets its real /c/<uuid> id after the first reply; adopt it in place. */
  adoptConversationId(conversationId: string): void {
    this.state = { ...this.state, conversationId };
    void this.persistState(this.state);
  }

  /** Queue the ownership transfer between old-id and new-id checkpoint writes. */
  transferConversationId(
    transfer: (snapshot: RunState) => Promise<RunState | null>,
  ): Promise<boolean> {
    const snapshot = this.state;
    const result = this.persistQueue.then(async () => {
      if (this.disposed) return false;
      const migrated = await transfer(snapshot);
      if (!migrated) return false;
      this.state = { ...this.state, conversationId: migrated.conversationId };
      return true;
    });
    this.persistQueue = result.catch((error) => {
      this.handleChromeFailure("conversation ownership transfer failed", error);
      return false;
    });
    return result;
  }

  /** Serialize storage writes and append one final snapshot before navigation/disposal. */
  flushState(): Promise<boolean> {
    return this.persistState(this.state);
  }

  private persistState(state: RunState, retry = false): Promise<boolean> {
    this.persistQueue = this.persistQueue
      .then(async () => {
        const conversationId = this.state.conversationId;
        const snapshot =
          state.conversationId === conversationId ? state : { ...state, conversationId };
        await this.writeSnapshot(snapshot, retry);
        return true;
      })
      .catch((err) => {
        this.handleChromeFailure("state save failed", err);
        return false;
      });
    return this.persistQueue;
  }

  private async writeSnapshot(state: RunState, retry: boolean): Promise<void> {
    try {
      await this.saveSnapshot(state);
    } catch (error) {
      if (!retry || this.disposed || isExtensionContextInvalidated(error)) throw error;
      await this.saveSnapshot(state);
    }
  }

  dispatch(event: MachineEvent, draft?: NativeDraft): Promise<boolean> | undefined {
    if (this.disposed) return;
    if (this.deferWhileBusy(event)) return;
    if (event.type === "REPLY_COMPLETE") this.reconcileQueueDelivery();
    let effectiveEvent: MachineEvent = event;
    if (event.type === "USER_RESUME") {
      effectiveEvent = this.prepareResume(event);
      if (this.state.initialPlanPending) draft = this.savedPlanDraft();
    }
    const previous = this.state;
    this.onDiagnosticEvent({ kind: "machine-event", event: effectiveEvent });
    const { state, effects } = reduce(this.state, effectiveEvent, this.settings);
    if (state === this.state) return;
    this.state = state;
    this.armAttachedReply(effectiveEvent);
    if (event.type === "USER_PAUSE") this.clearReloadRecoveryTimer();
    if (state.status === "inserting" && previous.status !== "inserting") {
      this.submissionEpoch += 1;
    }
    this.onDiagnosticEvent({
      kind: "state-transition",
      event: effectiveEvent,
      detail: {
        fromPhase: previous.phase,
        fromStatus: previous.status,
        toPhase: state.phase,
        toStatus: state.status,
        effects: effects.map((effect) => effect.do),
      },
    });
    if (previous.status === "cooldown" && state.status !== "cooldown") {
      this.clearCooldownTimer();
    }
    const persisted = this.persistState(
      state,
      event.type === "USER_QUEUE_NEXT" || event.type === "USER_QUEUE_DRAFT_CLEARED",
    );
    this.onChange(state);
    for (const effect of effects) void this.execute(effect, draft);
    return persisted;
  }

  private armAttachedReply(event: MachineEvent): void {
    if (event.type !== "USER_RESUME" || event.resumeMode !== "attach") return;
    this.networkCompletedCurrentTurn = false;
    this.clearNetworkSettleTimer();
    if (lastMessageRole() === "user") this.watcher.expectReply();
  }

  private prepareResume(event: Extract<MachineEvent, { type: "USER_RESUME" }>): MachineEvent {
    const lastUserText = event.lastUserText ?? lastUserMessageText();
    const resume = { ...event, ...(lastUserText ? { lastUserText } : {}) };
    if (this.shouldAttachNativeReply(lastUserText)) return this.prepareAttachedResume(resume);
    if (this.state.initialPlanPending) return resume;
    if (this.canRetryHandoff()) return { ...resume, resumeMode: "handoff" };
    if (this.state.status !== "awaiting_user") return this.prepareIdleResume(resume);
    const role = lastMessageRole();
    const message = role === "assistant" ? lastAssistantMessage() : null;
    if (message && this.isFreshAssistant(message)) return resume;
    if (message && this.matchesWaitingMarker(message)) {
      return { ...resume, resumeMode: "continue" };
    }
    return { ...resume, resumeMode: "wait" };
  }

  private prepareAttachedResume(
    resume: Extract<MachineEvent, { type: "USER_RESUME" }>,
  ): MachineEvent {
    const message = lastAssistantMessage();
    const baseline =
      message && (lastMessageRole() === "user" || !this.isFreshAssistant(message))
        ? message.key
        : undefined;
    return {
      ...resume,
      resumeMode: "attach",
      ...(baseline ? { baselineAssistantKey: baseline } : {}),
    };
  }

  private shouldAttachNativeReply(lastUserText: string | null): boolean {
    if (this.replyBusy()) return true;
    return (
      lastMessageRole() === "user" && Boolean(lastUserText) && !this.canResumeNativeInterruption()
    );
  }

  private canRetryHandoff(): boolean {
    const state = this.state;
    return Boolean(
      state.handoffPending ||
      (state.handoffReceipt &&
        state.lastLifecycleSignal === "conversation-handoff-started" &&
        state.errorCode === "composer-insert-failed" &&
        !lastMessageRole()),
    );
  }

  private prepareIdleResume(resume: Extract<MachineEvent, { type: "USER_RESUME" }>): MachineEvent {
    const message = lastMessageRole() === "assistant" ? lastAssistantMessage() : null;
    if (!message || !this.state.repo) return resume;
    const marker = message.marker ?? parseMarker(message.text);
    if (!marker || !this.isFreshAssistant(message)) {
      return { ...resume, resumeMode: "recover" };
    }
    return resume;
  }

  private savedPlanDraft(): NativeDraft | undefined {
    const draft = captureNativeDraft();
    return draft?.text.trim() === this.state.idea.trim() ? draft : undefined;
  }

  /** Re-derive the machine's position from the live DOM (resume, reload, manual resume). */
  reconcile(): void {
    this.reconcileLiveState(Date.now());
  }

  private readonly onVisibilityResume = (): void => {
    if (document.visibilityState === "visible") this.recoverAfterWake();
  };

  private readonly onPageShow = (): void => {
    this.recoverAfterWake();
  };

  private recoverAfterWake(): void {
    if (this.disposed) return;
    this.watcher.recoverFromWake();
    if (isActive(this.state) || this.state.status === "awaiting_user") {
      this.reconcileLiveState(Date.now());
    }
  }

  private onChatState(event: ChatStateEvent): void {
    if (this.disposed) return;
    this.onDiagnosticEvent({
      kind: "network-lifecycle",
      detail: {
        event: event.event,
        requestId: event.requestId ?? "",
        status: event.status ?? "",
        markerStatus: event.marker?.status ?? "",
        reason: event.reason ?? "",
      },
    });

    if (this.isObsoleteNetworkEvent(event)) return;
    switch (event.event) {
      case "generation-start":
        this.networkRequestId = event.requestId;
        this.networkActive = true;
        this.onGenerationStart();
        return;
      case "generation-interrupted":
        this.networkActive = false;
        this.onGenerationInterrupted();
        return;
      case "generation-unconfirmed":
        // Keep the logical generation busy until the correlated native recovery path succeeds.
        return;
      case "generation-complete":
        this.networkActive = false;
        this.onGenerationComplete(event);
        return;
      case "stream-status":
        this.onStreamStatus(event);
        return;
      case "generation-aborted":
        this.networkActive = false;
        this.onGenerationAborted(event);
        return;
    }
  }

  private onStreamStatus(event: ChatStateEvent): void {
    if (!this.isReplyInProgress() || this.networkCompletedCurrentTurn) return;
    if ((event.generationRequestId ?? null) !== (this.networkRequestId ?? null)) return;
    if (this.networkActive) {
      this.networkCompletionHint = event.status === "COMPLETE";
      return;
    }
    if (event.status === "COMPLETE") {
      this.scheduleNetworkSettleFallback(event.requestId ?? "status");
    }
  }

  private isObsoleteNetworkEvent(event: ChatStateEvent): boolean {
    if (event.conversationId && event.conversationId !== this.state.conversationId) return true;
    if (event.event !== "generation-complete" && event.event !== "generation-aborted") {
      return false;
    }
    if (!event.requestId || !this.networkRequestId) return false;
    return event.requestId !== this.networkRequestId || this.networkCompletedCurrentTurn;
  }

  private isInsertionOvertaken(): boolean {
    return this.state.status === "inserting" && this.watcher.isStreaming();
  }

  private deferWhileBusy(event: MachineEvent): boolean {
    switch (event.type) {
      case "USER_RESUME":
        return Boolean(queryGuideTarget("githubPermissionPrompt"));
      case "USER_RESOLVE_QUEUE":
      case "REPLY_COMPLETE":
      case "COOLDOWN_ELAPSED":
      case "RECOVERY_CONTINUE":
        return this.replyBusy();
      default:
        return false;
    }
  }

  private replyBusy(): boolean {
    return this.networkActive || this.nativeReplyBusy();
  }

  private nativeReplyBusy(): boolean {
    return (
      this.watcher.isStreaming() ||
      toolCallIndicatorVisible() ||
      Boolean(queryGuideTarget("githubPermissionPrompt"))
    );
  }

  private isReplyInProgress(): boolean {
    return this.state.status === "sending" || this.state.status === "streaming";
  }

  private isNewNativeUserTurn(): boolean {
    const status = this.state.status;
    return (
      (status === "awaiting_user" || status === "cooldown") &&
      this.watcher.isStreaming() &&
      lastMessageRole() === "user"
    );
  }

  private onGenerationStart(): void {
    this.networkCompletionHint = false;
    this.clearNetworkSettleTimer();
    this.clearReloadRecoveryTimer();
    this.networkCompletedCurrentTurn = false;
    const status = this.state.status;
    if (status === "inserting") {
      this.dispatch({ type: "USER_PAUSE" });
      return;
    }
    if (
      this.isReplyInProgress() ||
      status === "cooldown" ||
      status === "awaiting_user" ||
      (status === "paused" && this.canResumeNativeInterruption())
    ) {
      this.dispatch({ type: "STREAM_STARTED" });
    }
  }

  private canResumeNativeInterruption(): boolean {
    return (
      this.state.lastLifecycleSignal === "generation-interrupted" ||
      this.state.lastLifecycleSignal === "permission-required"
    );
  }

  private onGenerationInterrupted(): void {
    this.clearNetworkSettleTimer();
    if (this.pauseForGitHubPermission()) return;
    const phase = this.state.phase;
    if (phase === "planning" || phase === "developing" || phase === "plan_ready") {
      this.dispatch({ type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" });
      this.scheduleInterruptedRecovery();
    }
  }

  private onGenerationComplete(event: ChatStateEvent): void {
    this.clearNetworkSettleTimer();
    if (this.detectMaxLength() || !this.isReplyInProgress()) return;
    if (this.replyBusy()) {
      this.scheduleNetworkSettleFallback(event.requestId ?? "complete", event);
      return;
    }
    const markerText = event.marker?.text ?? "";
    const marker = parseMarker(markerText);
    if (!marker) {
      this.scheduleNetworkSettleFallback(event.requestId ?? "complete");
      return;
    }
    this.networkCompletedCurrentTurn = true;
    this.dispatch({
      type: "REPLY_COMPLETE",
      marker,
      text: markerText,
      assistantKey: `network:${event.requestId ?? "complete"}`,
    });
  }

  private onGenerationAborted(event: ChatStateEvent): void {
    this.clearNetworkSettleTimer();
    if (this.pauseForGitHubPermission() || !this.isReplyInProgress()) return;
    this.dispatch({
      type: "STREAM_INTERRUPTED",
      reason: event.reason ? `Generation interrupted (${event.reason})` : "Generation interrupted",
    });
    this.scheduleInterruptedRecovery();
  }

  private scheduleNetworkSettleFallback(requestId: string, event?: ChatStateEvent): void {
    if (this.networkSettleTimer !== undefined) return;
    const epoch = this.submissionEpoch;
    this.networkSettleTimer = setTimeout(
      () => {
        this.networkSettleTimer = undefined;
        if (epoch === this.submissionEpoch) this.settleNetworkFallback(requestId, event);
      },
      Math.max(this.settings.quietMs, 1500),
    );
  }

  private settleNetworkFallback(requestId: string, event?: ChatStateEvent): void {
    if (this.disposed || !this.isReplyInProgress() || this.detectMaxLength()) return;
    if (this.replyBusy()) {
      this.scheduleNetworkSettleFallback(requestId, event);
      return;
    }
    if (event) {
      this.onGenerationComplete(event);
      return;
    }
    this.reconcileLiveState(Date.now());
    if (!this.isReplyInProgress()) return;

    // A fresh transcript may still be settling. Let its normal quiet-window check finish.
    const message = lastMessageRole() === "assistant" ? lastAssistantMessage() : null;
    if (message && this.isFreshAssistant(message)) return;

    this.networkCompletedCurrentTurn = true;
    this.dispatch({
      type: "REPLY_COMPLETE",
      marker: null,
      text: "",
      assistantKey: `network-status:${requestId}`,
    });
  }

  private clearNetworkSettleTimer(): void {
    if (this.networkSettleTimer !== undefined) clearTimeout(this.networkSettleTimer);
    this.networkSettleTimer = undefined;
  }

  private scheduleInterruptedRecovery(): void {
    if (
      (this.state.status !== "paused" && this.state.status !== "streaming") ||
      this.state.lastLifecycleSignal !== "generation-interrupted"
    ) {
      return;
    }

    this.clearReloadRecoveryTimer();
    this.reloadRecoveryTimer = setTimeout(() => {
      this.reloadRecoveryTimer = undefined;
      this.recoverInterruptedState();
    }, INTERRUPTED_RECOVERY_MS);
  }

  private recoverInterruptedState(): void {
    if (this.pauseForGitHubPermission()) return;
    if (
      this.disposed ||
      (this.state.status !== "paused" && this.state.status !== "streaming") ||
      this.state.lastLifecycleSignal !== "generation-interrupted"
    ) {
      return;
    }

    if (this.detectMaxLength()) return;
    if (this.replyBusy()) {
      this.scheduleInterruptedRecovery();
      return;
    }

    const role = lastMessageRole();
    const assistant = role === "assistant" ? lastAssistantMessage() : null;
    if (assistant && this.isFreshAssistant(assistant)) {
      if (this.state.status === "paused") this.dispatch({ type: "STREAM_STARTED" });
      this.reconcileLiveState(Date.now());
      return;
    }

    this.onDiagnosticEvent({
      kind: "recovery",
      detail: { event: "interrupted-continuation" },
    });
    if (this.state.status === "paused") this.dispatch({ type: "USER_RESUME" });
    else this.dispatch({ type: "RECOVERY_CONTINUE" });
  }

  private clearReloadRecoveryTimer(): void {
    if (this.reloadRecoveryTimer !== undefined) clearTimeout(this.reloadRecoveryTimer);
    this.reloadRecoveryTimer = undefined;
  }

  private checkRuntime(): void {
    if (this.disposed) return;
    this.reconcileQueueDelivery();
    if (this.state.status === "idle") {
      this.restoreExistingCheckpoint();
      return;
    }
    if (this.pauseForGitHubPermission()) return;
    if (this.state.status === "paused") {
      if (
        this.state.lastLifecycleSignal === "generation-interrupted" &&
        !this.state.handoffStarted &&
        scanPageSignals() === "conversation-full"
      ) {
        this.detectMaxLength();
      }
      return;
    }
    if (!isActive(this.state) && this.state.status !== "awaiting_user") return;
    this.pollSignals();
    this.reconcileLiveState(Date.now());
  }

  private restoreExistingCheckpoint(): void {
    if (this.state.repo || this.replyBusy()) return;
    const checkpoint = completedCheckpoint(this.state.conversationId);
    if (checkpoint?.marker && !this.state.idea) {
      this.dispatch({
        type: "RESTORE_CHECKPOINT",
        marker: checkpoint.marker,
        assistantKey: checkpoint.key,
      });
    }
    if (this.state.repo || this.state.repoName) return;
    const repoName = latestRepository(this.state.conversationId);
    if (repoName) {
      this.dispatch({ type: "USER_UPDATE_DRAFT", idea: this.state.idea, repoName });
    }
  }

  private pauseForGitHubPermission(): boolean {
    if (!queryGuideTarget("githubPermissionPrompt")) return false;
    this.clearReloadRecoveryTimer();
    this.dispatch({ type: "PERMISSION_REQUIRED" });
    return true;
  }

  private detectMaxLength(): boolean {
    if (scanPageSignals() !== "conversation-full") return false;
    if (!this.state.handoffStarted) {
      this.dispatch({ type: "PAGE_SIGNAL", signal: "conversation-full" });
    }
    return true;
  }

  private pollSignals(): void {
    if (!isActive(this.state) && this.state.status !== "awaiting_user") return;
    const signal = scanPageSignals();
    if (!signal) {
      this.lastSignal = null;
      return;
    }
    if (signal === this.lastSignal) return;
    this.lastSignal = signal;
    this.dispatch({ type: "PAGE_SIGNAL", signal });
  }

  private reconcileQueueDelivery(): void {
    const state = this.state;
    if (!state.pendingQueuedUserText || !state.pendingQueueBaselineUserKey) return;
    if (state.status === "inserting" || !state.repo) return;
    const user = lastBoundUserMessage(state.conversationId);
    if (!user || user.key === state.pendingQueueBaselineUserKey) return;
    const expected = buildUserReply(state.pendingQueuedUserText, state.repo);
    if (user.text !== expected) return;
    this.dispatch({ type: "QUEUE_DELIVERY_CONFIRMED" });
  }

  private reconcileLiveState(now: number): void {
    this.reconcileQueueDelivery();
    this.reportLiveState();
    if (this.isInsertionOvertaken() || this.isNewNativeUserTurn()) {
      this.onGenerationStart();
      return;
    }
    if (this.state.status === "cooldown") {
      this.repairCooldown();
      return;
    }
    if (!this.isReplyInProgress() && this.state.status !== "awaiting_user") {
      this.resetObservedAssistant();
      return;
    }
    if (this.recoverMissingNetworkCompletion()) return;
    if (this.replyBusy()) {
      this.resetObservedAssistant();
      if (this.isReplyInProgress()) this.dispatch({ type: "STREAM_STARTED" });
      return;
    }
    const message = lastMessageRole() === "assistant" ? lastAssistantMessage() : null;
    if (!message || !this.isFreshAssistant(message)) {
      this.resetObservedAssistant();
      if (message && this.matchesWaitingMarker(message)) {
        this.dispatch({ type: "RESUME_RECHECK_FAILED" });
      }
      return;
    }
    this.observeAssistant(message, now);
  }

  /** Recover a lost terminal event only with a matching poll and a completed native turn. */
  private recoverMissingNetworkCompletion(): boolean {
    if (!this.networkActive || !this.networkCompletionHint || !this.isReplyInProgress()) {
      return false;
    }
    if (this.nativeReplyBusy()) return false;
    const message = completedCheckpoint(this.state.conversationId);
    if (!message?.marker || !this.isFreshAssistant(message)) return false;
    this.networkActive = false;
    this.networkCompletionHint = false;
    this.networkCompletedCurrentTurn = true;
    this.clearNetworkSettleTimer();
    this.dispatch({
      type: "REPLY_COMPLETE",
      marker: message.marker,
      text: message.text,
      assistantKey: message.key,
    });
    return true;
  }

  private reportLiveState(): void {
    const liveAssistant = lastAssistantMessage();
    this.onDiagnosticEvent({
      kind: "reconcile",
      detail: {
        status: this.state.status,
        phase: this.state.phase,
        watcherStreaming: this.watcher.isStreaming(),
        lastRole: lastMessageRole() ?? "none",
        assistantKey: liveAssistant?.key ?? "",
        assistantLength: liveAssistant?.text.length ?? 0,
        toolVisible: toolCallIndicatorVisible(),
      },
    });
  }

  private observeAssistant(message: AssistantMessage, now: number): void {
    const marker = message.marker ?? parseMarker(message.text);
    if (marker) {
      this.resetObservedAssistant();
      this.dispatch({
        type: "REPLY_COMPLETE",
        marker,
        text: message.text,
        assistantKey: message.key,
      });
      return;
    }

    // While explicitly waiting for the user, only a fresh protocol-bearing reply can
    // resume automation. Plain assistant prose should not create a recovery nudge.
    if (this.state.status === "awaiting_user") {
      this.resetObservedAssistant();
      return;
    }

    if (this.observedAssistantKey !== message.key || this.observedAssistantText !== message.text) {
      this.observedAssistantKey = message.key;
      this.observedAssistantText = message.text;
      this.observedAssistantSince = now;
      return;
    }

    if (now - this.observedAssistantSince >= this.settings.quietMs) {
      this.resetObservedAssistant();
      this.dispatch({
        type: "REPLY_COMPLETE",
        marker: null,
        text: message.text,
        assistantKey: message.key,
      });
    }
  }

  private consumeCompletedReply(text: string): void {
    const live = lastAssistantMessage();
    const assistantKey = live?.text === text ? live.key : undefined;
    this.resetObservedAssistant();
    this.dispatch({
      type: "REPLY_COMPLETE",
      marker: (assistantKey ? live?.marker : undefined) ?? parseMarker(text),
      text,
      ...(assistantKey ? { assistantKey } : {}),
    });
  }

  private matchesWaitingMarker(message: AssistantMessage): boolean {
    const marker = message.marker ?? parseMarker(message.text);
    const previous = this.state.lastMarker;
    return Boolean(
      marker &&
      previous &&
      (previous.status === "NEEDS_INPUT" || previous.status === "TESTING") &&
      marker.raw === previous.raw,
    );
  }

  private isFreshAssistant(message: AssistantMessage): boolean {
    if (message.key === this.state.lastProcessedAssistantKey) return false;
    if (message.key === this.state.replyBaselineAssistantKey) return false;
    return !(
      this.state.lastLifecycleSignal === "generation-complete" && this.matchesWaitingMarker(message)
    );
  }

  private resetObservedAssistant(): void {
    this.observedAssistantKey = undefined;
    this.observedAssistantText = "";
    this.observedAssistantSince = 0;
  }

  private async execute(effect: Effect, draft?: NativeDraft): Promise<void> {
    this.onDiagnosticEvent({ kind: "effect", effect });
    switch (effect.do) {
      case "insertAndSend": {
        await this.insertAndSend(effect.kind, effect.text, draft);
        break;
      }
      case "startCooldown": {
        this.scheduleCooldown(effect.ms);
        break;
      }
      case "notify": {
        if (!this.settings.notificationsEnabled) break;
        this.sendToBackground({ type: "notify", title: effect.title, message: effect.message });
        break;
      }
      case "badge": {
        this.sendToBackground({ type: "badge", text: effect.text });
        break;
      }
      case "showCompletion": {
        this.onShowCompletion();
        break;
      }
      case "handoffConversation": {
        await this.onConversationHandoff({ ...this.state });
        break;
      }
      case "reconcile": {
        this.reconcile();
        break;
      }
    }
  }

  private repairCooldown(): void {
    if (this.state.status !== "cooldown") return;
    const remaining = cooldownRemainingMs(this.state);
    if (remaining <= 0) {
      this.clearCooldownTimer();
      this.dispatch({ type: "COOLDOWN_ELAPSED" });
      return;
    }
    if (this.cooldownTimer === undefined) this.scheduleCooldown(remaining);
  }

  private scheduleCooldown(ms: number): void {
    if (this.cooldownTimer !== undefined || this.disposed) return;
    this.cooldownTimer = setTimeout(
      () => {
        this.cooldownTimer = undefined;
        this.dispatch({ type: "COOLDOWN_ELAPSED" });
      },
      Math.max(0, ms),
    );
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer !== undefined) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = undefined;
  }

  private buildPrompt(kind: PromptKind, text?: string): string {
    const repo = this.state.repo ?? this.state.repoName;
    switch (kind) {
      case "plan":
        return buildPlanPrompt({
          idea: this.state.idea,
          repo,
          templateRepo: this.settings.templateRepo,
          ...(this.state.resumeExisting ? { resumeExisting: true } : {}),
        });
      case "develop":
        return buildDevelopPrompt(this.settings, repo);
      case "continue":
        return buildContinuePrompt(this.settings, false, repo);
      case "contract_refresh":
        return buildContinuePrompt(this.settings, true, repo);
      case "nudge":
        return buildNudgePrompt(repo);
      case "handoff":
        return buildHandoffPrompt(this.state);
      case "user_text":
      case "queued_user_text":
        return buildUserReply(text ?? "", repo);
    }
  }

  private async insertAndSend(kind: PromptKind, text?: string, draft?: NativeDraft): Promise<void> {
    const epoch = this.submissionEpoch;
    const saved = await this.persistQueue;
    if (this.insertionCancelled(epoch)) return;
    if (!saved) {
      this.dispatch({ type: "INSERT_FAIL", detail: "project state was not saved; nothing sent" });
      return;
    }

    // The native composer owner guarantees its guard is restored even when this task exits early.
    await this.withComposerAccess(() => this.performInsertAndSend(kind, text, draft, epoch));
  }

  private async performInsertAndSend(
    kind: PromptKind,
    text: string | undefined,
    draft: NativeDraft | undefined,
    epoch: number,
  ): Promise<void> {
    if (this.detectMaxLength()) return;
    if (!(await this.composerAvailable(epoch))) return;
    if (this.insertionCancelled(epoch) || this.detectMaxLength()) return;
    if (this.replyBusy()) {
      this.dispatch({ type: "USER_PAUSE" });
      return;
    }
    if (!this.releasePlanDraft(kind, draft)) return;
    const prompt = this.buildPrompt(kind, text);
    if (!(await this.composerDraftSafe(kind, prompt, epoch))) return;
    if (this.insertionCancelled(epoch)) return;

    const cancelled = (): boolean => this.insertionCancelled(epoch);
    const inserted = await insertPrompt(prompt, cancelled, promptFormatting(kind, this.state.idea));
    this.onDiagnosticEvent({
      kind: "composer-insert",
      detail: {
        ok: inserted.ok,
        strategy: inserted.strategy,
        error: inserted.error,
        ...inserted.verification,
      },
    });
    if (cancelled()) return;
    if (!inserted.ok) {
      this.dispatch({ type: "INSERT_FAIL", detail: inserted.error ?? "unknown" });
      return;
    }

    this.armExpectedReply(kind);
    await this.sendInsertedPrompt(prompt, kind, epoch);
  }

  private releasePlanDraft(kind: PromptKind, draft?: NativeDraft): boolean {
    if (!draft) return true;
    if (
      kind === "plan" &&
      draft.text.trim() === this.state.idea.trim() &&
      clearNativeDraft(draft)
    ) {
      return true;
    }
    this.dispatch({
      type: "INSERT_FAIL",
      detail: "chat draft changed; saved project brief retained",
    });
    return false;
  }

  private async composerAvailable(epoch: number): Promise<boolean> {
    const health = await this.waitForComposerRestore();
    if (this.insertionCancelled(epoch)) return false;
    if (health.missing.length === 0) return true;

    this.dispatch({
      type: "INSERT_FAIL",
      detail: `page structure changed (missing: ${health.missing.join(", ")})`,
    });
    return false;
  }

  private insertionCancelled(epoch: number): boolean {
    return this.disposed || epoch !== this.submissionEpoch || this.state.status !== "inserting";
  }

  private async composerDraftSafe(
    kind: PromptKind,
    prompt: string,
    epoch: number,
  ): Promise<boolean> {
    const delayed = kind !== "plan" && kind !== "develop" && kind !== "user_text";
    if (!delayed) return true;

    for (let retry = 0; retry <= COMPOSER_BUSY_RETRIES; retry += 1) {
      if (this.insertionCancelled(epoch)) return false;
      if (
        composerIsEmpty() ||
        composerMatchesPrompt(prompt, promptFormatting(kind, this.state.idea))
      ) {
        return true;
      }
      if (retry === COMPOSER_BUSY_RETRIES) {
        this.dispatch({ type: "INSERT_FAIL", detail: "the composer has your draft in it" });
        return false;
      }
      await sleep(COMPOSER_BUSY_WAIT_MS);
    }
    return false;
  }

  private armExpectedReply(kind: PromptKind): void {
    this.networkCompletionHint = false;
    this.clearNetworkSettleTimer();
    this.networkRequestId = undefined;
    this.networkCompletedCurrentTurn = false;
    const baselineAssistantKey = lastAssistantMessage()?.key;
    let baselineUserKey: string | undefined;
    if (kind === "queued_user_text") {
      baselineUserKey = lastBoundUserMessage(this.state.conversationId)?.key;
    }
    this.dispatch({
      type: "INSERT_OK",
      ...(baselineAssistantKey ? { baselineAssistantKey } : {}),
      ...(baselineUserKey ? { baselineUserKey } : {}),
    });
  }

  private async readyToSubmit(kind: PromptKind, epoch: number): Promise<boolean> {
    const saved = await this.persistQueue;
    if (this.disposed || epoch !== this.submissionEpoch || this.state.status !== "sending") {
      return false;
    }
    if (!saved) {
      this.dispatch({
        type: "INSERT_FAIL",
        detail: "submission state was not saved; nothing sent",
        retryInitialPlan: kind === "plan",
      });
      return false;
    }
    return true;
  }

  private async sendInsertedPrompt(prompt: string, kind: PromptKind, epoch: number): Promise<void> {
    if (!(await this.readyToSubmit(kind, epoch))) return;
    if (this.detectMaxLength()) return;
    if (this.replyBusy()) {
      this.onDiagnosticEvent({
        kind: "composer-send-blocked",
        detail: {
          networkActive: this.networkActive,
          streaming: this.watcher.isStreaming(),
          toolVisible: toolCallIndicatorVisible(),
          permission: Boolean(queryGuideTarget("githubPermissionPrompt")),
        },
      });
      this.dispatch({ type: "USER_PAUSE" });
      return;
    }
    this.watcher.expectReply();
    const reservation = this.state.pendingQueuedUserText;
    const obsolete = (): boolean => this.disposed || epoch !== this.submissionEpoch;
    const cancelled = (): boolean => obsolete() || !this.isReplyInProgress();
    const sent = await clickSend(
      prompt,
      () => this.watcher.isStreaming(),
      cancelled,
      this.authorizeSend,
      promptFormatting(kind, this.state.idea),
    );
    this.onDiagnosticEvent({
      kind: "composer-send",
      detail: { ok: sent.ok, error: sent.error },
    });
    if (obsolete()) return;
    if (cancelled()) {
      if (sent.ok && this.state.pendingQueuedUserText) this.dispatch({ type: "SEND_OK" });
      return;
    }
    if (this.detectMaxLength()) return;
    if (!sent.ok) {
      if (reservation && !this.state.pendingQueuedUserText) return;
      this.watcher.cancelExpectedReply();
      this.dispatch({ type: "SEND_FAIL", detail: sent.error ?? "unknown" });
      return;
    }
    this.dispatch({ type: "SEND_OK" });
  }

  private async waitForComposerRestore(): Promise<ReturnType<typeof healthCheck>> {
    let health = healthCheck();
    for (
      let retry = 0;
      retry < COMPOSER_RESTORE_RETRIES && health.missing.includes("composer");
      retry += 1
    ) {
      await sleep(COMPOSER_RESTORE_WAIT_MS);
      if (this.disposed) return health;
      health = healthCheck();
    }
    return health;
  }

  private sendToBackground(message: BgRequest): void {
    void chrome.runtime
      .sendMessage(message)
      .catch((err) => this.handleChromeFailure("background message failed", err, true));
  }

  private handleChromeFailure(message: string, error: unknown, debug = false): void {
    if (isExtensionContextInvalidated(error)) {
      this.dispose();
      this.onContextInvalidated();
      return;
    }
    if (debug) log.debug(message, error);
    else log.warn(message, error);
  }
}

function promptFormatting(kind: PromptKind, idea: string): PromptFormatting {
  if (kind === "plan") {
    const brief = idea.trim();
    return /[\r\n\t]|\s{2,}/.test(brief) ? { verbatim: brief } : true;
  }
  return (
    kind === "continue" || kind === "contract_refresh" || kind === "nudge" || kind === "handoff"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
