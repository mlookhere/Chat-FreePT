import { buildHandoffPrompt, canonicalPrompt } from "../common/prompts";
import { isAutomaticRolloverSource, prepareConversationHandoff } from "../common/state-machine";
import {
  acquireTabLock,
  adoptConversationOwnership,
  loadRun,
  releaseTabLock,
  saveOwnedHandoff,
} from "../common/storage";
import type { RunState } from "../common/types";
import {
  conversationIdFromUrl,
  freshConversationUrl,
  matchesRolloverScope,
  type RolloverBinding,
} from "./navigation";
import { lastBoundUserMessage } from "./transcript";

/** A rollover must use receipt-based recovery, not ordinary new-chat ID adoption. */
export function requiresHandoffEvidence(state: RunState): boolean {
  return Boolean(state.handoffPending || state.handoffReceipt || state.handoffStarted);
}

/** A unique, bound native user turn is positive evidence that the handoff was already sent. */
export function observedHandoff(
  state: RunState,
  binding: RolloverBinding,
  userText: string | undefined,
): RunState | null {
  if (state.conversationId !== binding.pendingId || state.repo !== binding.repo) return null;
  if (state.handoffReceipt !== binding.pendingId) return null;
  if (state.phase !== "planning" && state.phase !== "developing") return null;
  if (
    !userText ||
    canonicalPrompt(userText, true) !== canonicalPrompt(buildHandoffPrompt(state), true)
  ) {
    return null;
  }
  if (!["paused", "inserting", "sending", "streaming", "error"].includes(state.status)) return null;
  if (state.status === "paused" && !state.handoffPending) return state;
  const recovered: RunState = {
    ...state,
    handoffPending: false,
    status: "streaming",
    lastLifecycleSignal: "generation-start",
  };
  delete recovered.pauseReason;
  delete recovered.errorCode;
  return recovered;
}

const HYDRATION_ATTEMPTS = 20;
const HYDRATION_INTERVAL_MS = 500;

/** Wait for a native bound turn, never infer identity from an empty composer. */
async function waitForBoundUser(
  destination: string,
  isCurrent: () => boolean,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < HYDRATION_ATTEMPTS; attempt += 1) {
    if (!isCurrent()) return undefined;
    const user = lastBoundUserMessage(destination);
    if (user) return user.text;
    await new Promise<void>((resolve) => setTimeout(resolve, HYDRATION_INTERVAL_MS));
  }
  return undefined;
}

/** Transfer only a revalidated native receipt while holding the pending checkpoint lock. */
async function adoptObservedHandoff(
  binding: RolloverBinding,
  destination: string,
  nonce: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!(await acquireTabLock(binding.pendingId, nonce))) return false;
  try {
    const state = await loadRun(binding.pendingId);
    if (!state || !isCurrent()) return false;
    const user = lastBoundUserMessage(destination);
    const recovered = observedHandoff(state, binding, user?.text);
    if (!recovered) return false;
    const adopted = await adoptConversationOwnership(recovered, destination, nonce);
    if (!adopted) return false;
    if (!isCurrent()) await releaseTabLock(destination, nonce);
    return true;
  } finally {
    await releaseTabLock(binding.pendingId, nonce);
  }
}

/** Recognize a completed transfer if the browser exited before clearing its session pointer. */
function matchesTransferredHandoff(state: RunState, binding: RolloverBinding): boolean {
  return state.repo === binding.repo && state.handoffReceipt === binding.pendingId;
}

/** Retry a staged handoff only on its unchanged, automatically paused source. */
export function canRetryPreparation(
  binding: RolloverBinding,
  source: RunState,
  href: string,
): boolean {
  if (!binding.stage || !isAutomaticRolloverSource(source)) return false;
  if (source.conversationId !== binding.sourceId || source.repo !== binding.repo) return false;
  if (source.updatedAt !== binding.sourceUpdatedAt) return false;
  return (
    conversationIdFromUrl(href) === binding.sourceId && freshConversationUrl(href) === binding.scope
  );
}

/** Reuse the same successor ID if its storage write completed before the browser exited. */
export async function ensurePreparedCheckpoint(
  binding: RolloverBinding,
  source: RunState,
  nonce: string,
): Promise<boolean> {
  const existing = await loadRun(binding.pendingId);
  if (existing) {
    return (
      matchesTransferredHandoff(existing, binding) &&
      existing.handoffPending === true &&
      existing.status === "paused"
    );
  }
  // A ready pointer may already have transferred; absence is not permission to recreate it.
  if (binding.stage !== "preparing") return false;
  const next = prepareConversationHandoff(source, binding.pendingId, Date.now());
  return saveOwnedHandoff(binding.sourceId, next, nonce);
}

/** Recover an already-submitted handoff before a fresh controller can seed the chat again. */
export async function recoverPreallocatedHandoff(
  binding: RolloverBinding,
  href: string,
  nonce: string,
  isCurrent: () => boolean = () => location.href === href,
): Promise<boolean> {
  const destination = conversationIdFromUrl(href);
  if (!destination || !matchesRolloverScope(binding, href)) return false;
  const existing = await loadRun(destination);
  if (existing) return isCurrent() && matchesTransferredHandoff(existing, binding);
  const pending = await loadRun(binding.pendingId);
  if (!pending || !matchesTransferredHandoff(pending, binding)) return false;
  const userText = await waitForBoundUser(destination, isCurrent);
  if (!userText || !isCurrent()) return false;
  return adoptObservedHandoff(binding, destination, nonce, isCurrent);
}
