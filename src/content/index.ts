import { log } from "../common/log";
import { buildHandoffPrompt } from "../common/prompts";
import { isActive, isAutomaticRolloverSource, newRunState } from "../common/state-machine";
import {
  acquireTabLock,
  adoptConversationOwnership,
  heartbeatTabLock,
  loadRun,
  loadSettings,
  releaseTabLock,
  saveOwnedRun,
} from "../common/storage";
import type { RunState, Settings } from "../common/types";
import type { ContentRequest } from "../common/types";
import { ensureChatStateBridge } from "./chat-state";
import { DiagnosticsRecorder } from "./diagnostics";
import { createExtensionContextGuard } from "./extension-context";
import {
  canRetryPreparation,
  ensurePreparedCheckpoint,
  recoverPreallocatedHandoff,
  requiresHandoffEvidence,
} from "./handoff-recovery";
import {
  conversationIdFromUrl,
  freshConversationUrl,
  matchesRolloverScope,
  parseRolloverBinding,
  serializeNavigation,
  watchNavigation,
  type RolloverBinding,
} from "./navigation";
import { chatGptPageMode, type ChatGptPageMode } from "./page-mode";
import { RunController } from "./run-controller";
import { require_ } from "./selectors";
import { Panel } from "./ui/panel";

const HEARTBEAT_MS = 5000;
const TAKEOVER_RETRY_MS = 5000;
const ROLLOVER_SESSION_KEY = "cfpt:conversation-rollover:v1";
const tabNonce = crypto.randomUUID();

let panel: Panel | null = null;
let controller: RunController | null = null;
let currentConvId = "";
let currentScope = "";
let pageSuspended = false;
let pageEpoch = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let takeoverTimer: ReturnType<typeof setTimeout> | undefined;
let stopNavigation: (() => void) | undefined;

const diagnostics = new DiagnosticsRecorder({
  getRunState: () => controller?.state ?? null,
  onStatus: (status) => panel?.setDiagnosticsStatus(status),
});

const contextGuard = createExtensionContextGuard(() => shutdownInvalidatedContext());

function pageInactive(): boolean {
  return pageSuspended || contextGuard.invalidated;
}

function readRollover(): RolloverBinding | null {
  try {
    return parseRolloverBinding(sessionStorage.getItem(ROLLOVER_SESSION_KEY));
  } catch {
    return null;
  }
}

function pendingRolloverId(): string | null {
  const binding = readRollover();
  return binding && matchesRolloverScope(binding, location.href) ? binding.pendingId : null;
}

function rememberRollover(binding: RolloverBinding): boolean {
  try {
    sessionStorage.setItem(ROLLOVER_SESSION_KEY, JSON.stringify(binding));
    return true;
  } catch {
    log.warn("Cannot bind pending handoff to this tab; retaining source checkpoint.");
    return false;
  }
}

function clearRollover(conversationId: string): void {
  try {
    if (readRollover()?.pendingId === conversationId) {
      sessionStorage.removeItem(ROLLOVER_SESSION_KEY);
    }
  } catch {
    // Best-effort cleanup only.
  }
}

function conversationKeyFromLocation(): string {
  return (
    conversationIdFromUrl(location.href) ?? pendingRolloverId() ?? `pending:${crypto.randomUUID()}`
  );
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
  heartbeatTimer = undefined;
}

function stopTakeoverRetry(): void {
  if (takeoverTimer !== undefined) clearTimeout(takeoverTimer);
  takeoverTimer = undefined;
}

function shutdownInvalidatedContext(): void {
  stopHeartbeat();
  stopTakeoverRetry();
  stopNavigation?.();
  stopNavigation = undefined;
  controller?.dispose();
  controller = null;
  panel?.dispose();
  panel = null;
  diagnostics.dispose();
}

function reportAsyncFailure(message: string, error: unknown): void {
  if (contextGuard.handle(error)) return;
  log.warn(message, error);
}

async function releaseOwnedLock(conversationId: string): Promise<void> {
  if (contextGuard.invalidated || !conversationId) return;
  try {
    await releaseTabLock(conversationId, tabNonce);
  } catch (error) {
    reportAsyncFailure("tab lock release failed", error);
  }
}

async function disposeControllerPersisted(): Promise<void> {
  const ctl = controller;
  controller = null;
  if (!ctl) return;
  ctl.dispose();
  await ctl.flushState();
}

function startHeartbeat(): void {
  stopHeartbeat();
  if (pageInactive()) return;
  heartbeatTimer = setInterval(() => {
    if (pageInactive()) {
      stopHeartbeat();
      return;
    }
    const conversationId = currentConvId;
    void heartbeatTabLock(conversationId, tabNonce)
      .then((owned) => {
        if (!owned) loseOwnership(conversationId);
      })
      .catch((error) => reportAsyncFailure("tab lock heartbeat failed", error));
  }, HEARTBEAT_MS);
}

function ownsSourceRoute(ctl: RunController, href: string): boolean {
  return !pageInactive() && controller === ctl && location.href === href;
}

function preparationBinding(state: RunState, href: string): RolloverBinding | null {
  const previous = readRollover();
  if (previous?.sourceId === state.conversationId) {
    return canRetryPreparation(previous, state, href) ? previous : null;
  }
  if (!state.repo || !isAutomaticRolloverSource(state)) return null;
  return {
    pendingId: `pending:${crypto.randomUUID()}`,
    sourceId: state.conversationId,
    scope: freshConversationUrl(href),
    repo: state.repo,
    stage: "preparing",
    sourceUpdatedAt: state.updatedAt,
  };
}

async function commitPreparation(ctl: RunController, href: string): Promise<boolean> {
  const source = ctl.state;
  const binding = preparationBinding(source, href);
  if (!binding || !rememberRollover(binding)) return false;
  if (!(await ensurePreparedCheckpoint(binding, source, tabNonce))) return false;
  if (!ownsSourceRoute(ctl, href) || ctl.state !== source) return false;
  return rememberRollover({ ...binding, stage: "ready" });
}

async function rolloverConversation(state: RunState): Promise<void> {
  const ctl = controller;
  if (pageInactive() || !state.repo || !ctl) return;
  const sourceUrl = location.href;
  if (state.conversationId !== currentConvId) return;

  try {
    if (!(await ctl.flushState())) return;
    if (!ownsSourceRoute(ctl, sourceUrl)) return;
    if (!(await commitPreparation(ctl, sourceUrl))) return;
    ctl.dispose();
    controller = null;
    stopHeartbeat();
    stopTakeoverRetry();
    await releaseOwnedLock(state.conversationId);
    if (pageInactive() || location.href !== sourceUrl) return;
    window.location.assign(freshConversationUrl(sourceUrl));
  } catch (error) {
    reportAsyncFailure("automatic conversation handoff failed", error);
  }
}

function isCurrentConversationRoute(href: string, conversationId: string): boolean {
  if (freshConversationUrl(href) !== currentScope) return false;
  const urlConv = conversationIdFromUrl(href);
  return conversationId.startsWith("pending:") ? urlConv === null : urlConv === conversationId;
}

async function authorizeCurrentSend(): Promise<boolean> {
  const conversationId = currentConvId;
  const ctl = controller;
  const started = Date.now();
  const href = location.href;
  if (pageInactive() || !isCurrentConversationRoute(href, conversationId)) return false;
  try {
    if (!(await heartbeatTabLock(conversationId, tabNonce))) {
      loseOwnership(conversationId);
      return false;
    }
    return (
      !pageInactive() &&
      ctl !== null &&
      controller === ctl &&
      currentConvId === conversationId &&
      location.href === href &&
      Date.now() - started < HEARTBEAT_MS
    );
  } catch (error) {
    reportAsyncFailure("send ownership check failed", error);
    return false;
  }
}

function startController(state: RunState, settings: Settings): void {
  if (pageInactive()) return;
  stopTakeoverRetry();
  startHeartbeat();
  const ctl = new RunController(state, settings, {
    onChange: (next) => {
      panel?.render(next);
      diagnostics.captureSnapshot("controller-change", true);
    },
    onShowCompletion: () => {
      if (controller) panel?.showCompletion(controller.state);
    },
    onConversationHandoff: (handoffState) => rolloverConversation(handoffState),
    onContextInvalidated: () => contextGuard.invalidate(),
    onDiagnosticEvent: (event) => diagnostics.recordControllerEvent(event),
    saveSnapshot: async (snapshot) => {
      if (await saveOwnedRun(snapshot, tabNonce)) return;
      loseOwnership(snapshot.conversationId);
      throw new Error("conversation ownership lost; snapshot not saved");
    },
    authorizeSend: authorizeCurrentSend,
    withComposerAccess: async (task) => {
      if (panel) return panel.withNativeComposerAccess(task);
      return task();
    },
  });
  controller = ctl;
  panel?.render(ctl.state);

  if (resumePreparation(ctl)) return;

  if (state.handoffPending) {
    log.info("resuming project in a new conversation");
    setTimeout(() => {
      if (controller === ctl && !pageInactive()) ctl.dispatch({ type: "HANDOFF_READY" });
    }, 500);
    return;
  }

  if (state.phase === "plan_ready" && state.status === "awaiting_user") {
    log.info("auto-advancing legacy plan-ready state into development");
    setTimeout(() => {
      if (controller === ctl && !pageInactive()) {
        ctl.dispatch({ type: "USER_START_DEVELOPMENT" });
      }
    }, 500);
    return;
  }

  if (isActive(state)) {
    log.info("resuming active run", state.phase, state.status);
    setTimeout(() => {
      if (controller === ctl && !pageInactive()) ctl.reconcile();
    }, 2000);
  }
}

function resumePreparation(ctl: RunController): boolean {
  const binding = readRollover();
  const href = location.href;
  if (!binding || !canRetryPreparation(binding, ctl.state, href)) return false;
  void navigate
    .enqueue(async () => {
      if (ownsSourceRoute(ctl, href)) await rolloverConversation(ctl.state);
    })
    .catch((error) => reportAsyncFailure("handoff preparation retry failed", error));
  return true;
}

function enterPassive(state: RunState): void {
  if (pageInactive()) return;
  controller?.dispose();
  controller = null;
  stopHeartbeat();
  panel?.render(state, true);
  scheduleTakeover(state.conversationId);
}

function scheduleTakeover(conversationId: string): void {
  stopTakeoverRetry();
  if (pageInactive()) return;
  takeoverTimer = setTimeout(() => {
    takeoverTimer = undefined;
    void navigate
      .enqueue(() => tryTakeover(conversationId))
      .catch((error) => reportAsyncFailure("ownership retry failed", error));
  }, TAKEOVER_RETRY_MS);
}

function canTakeover(conversationId: string): boolean {
  if (pageInactive() || controller || conversationId !== currentConvId) return false;
  return isCurrentConversationRoute(location.href, conversationId);
}

async function tryTakeover(conversationId: string): Promise<void> {
  if (!canTakeover(conversationId)) return;

  let acquired = false;
  try {
    acquired = await acquireTabLock(conversationId, tabNonce);
    if (!acquired) {
      scheduleTakeover(conversationId);
      return;
    }

    const [settings, stored] = await Promise.all([loadSettings(), loadRun(conversationId)]);
    if (!canTakeover(conversationId)) {
      await releaseOwnedLock(conversationId);
      return;
    }

    const state = stored ?? newRunState(conversationId, Date.now());
    if (!validPendingHandoff(state)) {
      await releaseOwnedLock(conversationId);
      return;
    }
    startController(state, settings);
    log.info("took over conversation after previous tab became inactive");
  } catch (error) {
    if (contextGuard.handle(error)) return;
    if (acquired) await releaseOwnedLock(conversationId);
    log.warn("conversation ownership retry failed", error);
    if (canTakeover(conversationId)) scheduleTakeover(conversationId);
  }
}

function loseOwnership(conversationId: string): void {
  if (contextGuard.invalidated || !controller || conversationId !== currentConvId) return;
  const state = controller.state;
  if (state.conversationId !== conversationId) return;
  log.info("conversation ownership moved to another tab; becoming passive");
  enterPassive(state);
}

function validPendingHandoff(state: RunState): boolean {
  if (!state.conversationId.startsWith("pending:")) return true;
  const binding = readRollover();
  if (!requiresHandoffEvidence(state) && binding?.pendingId !== state.conversationId) return true;
  if (!binding || binding.pendingId !== state.conversationId) return false;
  if (binding.repo !== state.repo) return false;
  return matchesRolloverScope(binding, location.href);
}

async function initConversation(convId: string): Promise<void> {
  if (pageInactive()) return;
  const href = location.href;
  await disposeControllerPersisted();
  if (pageInactive() || location.href !== href) return;
  stopHeartbeat();
  stopTakeoverRetry();
  currentConvId = convId;
  currentScope = freshConversationUrl(href);

  const settings = await loadSettings();
  const locked = await acquireTabLock(convId, tabNonce);
  const stored = await loadRun(convId);
  const state = stored ?? newRunState(convId, Date.now());
  if (pageInactive() || location.href !== href) {
    if (locked) await releaseOwnedLock(convId);
    currentConvId = "";
    currentScope = "";
    return;
  }
  if (!validPendingHandoff(state)) {
    if (locked) await releaseOwnedLock(convId);
    log.warn("Pending handoff binding mismatch; automation not started.");
    panel?.render(state, true);
    return;
  }
  if (!locked) {
    log.info("another tab is driving this conversation; staying passive");
    enterPassive(state);
    return;
  }

  startController(state, settings);
}

async function deactivateConversation(): Promise<void> {
  stopTakeoverRetry();
  stopHeartbeat();
  await disposeControllerPersisted();
  const previous = currentConvId;
  currentConvId = "";
  currentScope = "";
  await releaseOwnedLock(previous);
}

async function leaveConversationForUtilityPage(mode: ChatGptPageMode): Promise<void> {
  panel?.toggle(false);
  await deactivateConversation();
  if (!contextGuard.invalidated) {
    log.debug(`Chat FreePT idle on expected non-composer route (${mode})`);
  }
}

async function activateComposerPage(): Promise<void> {
  if (pageInactive() || panel) return;
  try {
    await require_("composer", 45000, 500);
  } catch {
    const mode = chatGptPageMode(location.href);
    if (mode !== "composer") {
      log.debug(`Chat FreePT idle on expected non-composer route (${mode})`);
      return;
    }
    log.warn("composer never appeared; Chat FreePT idle (logged out or layout change?)");
    return;
  }
  if (pageInactive() || chatGptPageMode(location.href) !== "composer" || panel) return;

  panel = new Panel({
    onEvent: (event, draft) => controller?.dispatch(event, draft),
    getHandoffPrompt: () => (controller ? buildHandoffPrompt(controller.state) : ""),
    getDiagnosticsStatus: () => diagnostics.status,
    onDiagnosticsStart: () => diagnostics.start(),
    onDiagnosticsStop: () => diagnostics.stop(),
    onDiagnosticsExport: () => diagnostics.exportFile(),
    onContextInvalidated: () => contextGuard.invalidate(),
  });
  await recoverAndInitialize();
  if (!contextGuard.invalidated) log.info("Chat FreePT ready");
}

async function recoverAndInitialize(): Promise<void> {
  const href = location.href;
  const binding = readRollover();
  if (binding) {
    const isCurrent = (): boolean => !pageInactive() && location.href === href;
    const recovered = await recoverPreallocatedHandoff(binding, href, tabNonce, isCurrent);
    if (recovered) clearRollover(binding.pendingId);
  }
  if (pageInactive() || location.href !== href) return;
  await initConversation(conversationKeyFromLocation());
}

/** Ordinary newly created chats can retain their live controller during ID adoption. */
async function adoptOrdinaryConversation(ctl: RunController, urlConv: string): Promise<void> {
  const pendingId = currentConvId;
  stopHeartbeat();
  let migrated;
  try {
    migrated = await ctl.transferConversationId((snapshot) =>
      adoptConversationOwnership(snapshot, urlConv, tabNonce),
    );
  } catch (error) {
    if (contextGuard.handle(error)) return;
    log.warn("failed to adopt permanent conversation id", error);
    startHeartbeat();
    return;
  }

  if (!migrated) {
    await disposeControllerPersisted();
    await releaseOwnedLock(pendingId);
    if (contextGuard.invalidated) return;
    currentConvId = urlConv;
    const state = (await loadRun(urlConv)) ?? newRunState(urlConv, Date.now());
    log.info("permanent conversation adoption refused; preserving pending checkpoint");
    enterPassive(state);
    return;
  }

  currentConvId = urlConv;
  await ctl.flushState();
  panel?.render(ctl.state);
  startHeartbeat();
  log.info("adopted conversation id", urlConv);
}

async function onComposerNavigate(href: string): Promise<void> {
  const urlConv = conversationIdFromUrl(href);
  const sameScope = freshConversationUrl(href) === currentScope;
  const pending = currentConvId.startsWith("pending:");

  if (sameScope && (urlConv === currentConvId || (!urlConv && pending))) return;
  const ctl = controller;
  if (urlConv && pending && sameScope && ctl && !requiresHandoffEvidence(ctl.state)) {
    await adoptOrdinaryConversation(ctl, urlConv);
    return;
  }

  // Rollover destinations must prove their identity through the native handoff receipt.
  await deactivateConversation();
  if (pageInactive()) return;
  if (location.href === href) await recoverAndInitialize();
}

async function onNavigate(href: string): Promise<void> {
  if (pageInactive()) return;
  const mode = chatGptPageMode(href);
  if (mode !== "composer") {
    await leaveConversationForUtilityPage(mode);
    return;
  }
  if (!panel) {
    await activateComposerPage();
    return;
  }
  await onComposerNavigate(href);
}

const navigate = serializeNavigation(onNavigate);

function startNavigation(): void {
  stopNavigation?.();
  stopNavigation = watchNavigation((href) => {
    void navigate(href).catch((error) => reportAsyncFailure("navigation handling failed", error));
  });
}

function suspendPage(): void {
  pageEpoch += 1;
  pageSuspended = true;
  stopTakeoverRetry();
  stopHeartbeat();
  stopNavigation?.();
  stopNavigation = undefined;
  // Cancel live sends immediately, then flush/release after any in-flight ID transfer.
  controller?.dispose();
  void navigate
    .enqueue(deactivateConversation)
    .catch((error) => reportAsyncFailure("pagehide checkpoint failed", error));
}

function restorePage(event: PageTransitionEvent): void {
  if (!event.persisted || !pageSuspended || contextGuard.invalidated) return;
  const epoch = pageEpoch;
  void navigate
    .enqueue(async () => {
      if (epoch !== pageEpoch || !pageSuspended || contextGuard.invalidated) return;
      pageSuspended = false;
      startNavigation();
      await onNavigate(location.href);
    })
    .catch((error) => reportAsyncFailure("pageshow recovery failed", error));
}

function installLifecycleListeners(): void {
  chrome.runtime.onMessage.addListener((message: ContentRequest) => {
    if (message.type === "toggle-panel") panel?.toggle();
  });
  window.addEventListener("pagehide", suspendPage);
  window.addEventListener("pageshow", restorePage);
  startNavigation();
}

async function boot(): Promise<void> {
  // Old content worlds can outlive an unpacked extension reload. Do not
  // register listeners or partially mount a launcher with revoked APIs.
  if (
    typeof globalThis.chrome?.runtime?.sendMessage !== "function" ||
    typeof globalThis.chrome?.runtime?.onMessage?.addListener !== "function"
  ) {
    log.warn("Chat FreePT extension context unavailable; reload the ChatGPT tab.");
    return;
  }
  ensureChatStateBridge();
  installLifecycleListeners();
  const mode = chatGptPageMode(location.href);
  if (mode !== "composer") {
    log.debug(`Chat FreePT idle on expected non-composer route (${mode})`);
    return;
  }
  await navigate(location.href);
}

void boot().catch((error) => reportAsyncFailure("Chat FreePT boot failed", error));
