import { buildHandoffPrompt } from "../common/prompts";
import {
  acquireTabLock,
  adoptConversationOwnership,
  loadRun,
  releaseTabLock,
} from "../common/storage";
import type { RunState } from "../common/types";
import { conversationIdFromUrl, matchesRolloverScope, type RolloverBinding } from "./navigation";
import { lastBoundUserMessage } from "./transcript";

/** A unique, bound native user turn is positive evidence that the handoff was already sent. */
export function observedHandoff(
  state: RunState,
  binding: RolloverBinding,
  userText: string | undefined,
): RunState | null {
  if (state.conversationId !== binding.pendingId || state.repo !== binding.repo) return null;
  if (state.handoffReceipt !== binding.pendingId) return null;
  if (state.phase !== "planning" && state.phase !== "developing") return null;
  if (!userText || userText !== buildHandoffPrompt(state).trim()) return null;
  if (!["paused", "inserting", "sending", "streaming"].includes(state.status)) return null;
  if (state.status === "paused" && !state.handoffPending) return state;
  return {
    ...state,
    handoffPending: false,
    status: "streaming",
    lastLifecycleSignal: "generation-start",
  };
}

/** Recover an already-submitted handoff before a fresh controller can seed the chat again. */
export async function recoverPreallocatedHandoff(
  binding: RolloverBinding,
  href: string,
  nonce: string,
): Promise<boolean> {
  const destination = conversationIdFromUrl(href);
  if (!destination || !matchesRolloverScope(binding, href)) return false;
  if (!(await acquireTabLock(binding.pendingId, nonce))) return false;
  try {
    const state = await loadRun(binding.pendingId);
    if (!state || location.href !== href) return false;
    const user = lastBoundUserMessage(destination);
    const recovered = observedHandoff(state, binding, user?.text);
    if (!recovered) return false;
    const adopted = await adoptConversationOwnership(recovered, destination, nonce);
    if (!adopted) return false;
    if (location.href !== href) await releaseTabLock(destination, nonce);
    return true;
  } finally {
    await releaseTabLock(binding.pendingId, nonce);
  }
}
