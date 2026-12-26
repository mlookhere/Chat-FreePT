import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHandoffPrompt } from "../src/common/prompts";
import {
  newRunState,
  prepareConversationHandoff,
  ROLLOVER_PAUSE_REASON,
} from "../src/common/state-machine";
import { acquireTabLock, loadRun, saveRun } from "../src/common/storage";
import {
  canRetryPreparation,
  ensurePreparedCheckpoint,
  observedHandoff,
  recoverPreallocatedHandoff,
  requiresHandoffEvidence,
} from "../src/content/handoff-recovery";
import { installChromeMock } from "./chrome-mock";

const binding = {
  pendingId: "pending:receipt",
  sourceId: "source",
  scope: "https://chatgpt.com/g/g-p-example/project",
  repo: "owner/project",
};
const source = {
  ...newRunState("source", 1),
  repo: binding.repo,
  repoName: binding.repo,
  repoMode: "existing" as const,
  phase: "developing" as const,
};
const pending = prepareConversationHandoff(source, binding.pendingId, 2);

describe("preallocated handoff evidence", () => {
  it("requires evidence throughout the rollover lifecycle, including legacy checkpoints", () => {
    expect(requiresHandoffEvidence(newRunState("pending:ordinary", 1))).toBe(false);
    expect(requiresHandoffEvidence(pending)).toBe(true);
    expect(requiresHandoffEvidence({ ...pending, handoffPending: false })).toBe(true);
    const legacyPending = { ...pending };
    delete legacyPending.handoffReceipt;
    expect(requiresHandoffEvidence(legacyPending)).toBe(true);
    const legacy = { ...newRunState("pending:legacy", 1), handoffStarted: true };
    expect(requiresHandoffEvidence(legacy)).toBe(true);
  });

  it("attaches to a submitted handoff instead of sending the seed again", () => {
    const prompt = buildHandoffPrompt(pending).trim();
    expect(prompt).toContain(binding.pendingId);
    expect(observedHandoff(pending, binding, prompt)).toMatchObject({
      conversationId: binding.pendingId,
      status: "streaming",
      handoffPending: false,
    });
  });

  it("accepts reflowed full handoff text but rejects missing tokens", () => {
    const prompt = buildHandoffPrompt(pending).replace(/\s+/g, " ").trim();
    expect(observedHandoff(pending, binding, prompt)?.status).toBe("streaming");
    expect(observedHandoff(pending, binding, prompt.replace("Handoff reference:", ""))).toBeNull();
  });

  it("recovers a manually submitted seed after an insertion error", () => {
    const failed = {
      ...pending,
      status: "error" as const,
      handoffPending: false,
      errorCode: "composer-insert-failed" as const,
      pauseReason: "insertion failed",
    };
    const recovered = observedHandoff(failed, binding, buildHandoffPrompt(failed));
    expect(recovered?.status).toBe("streaming");
    expect(recovered?.errorCode).toBeUndefined();
    expect(recovered?.pauseReason).toBeUndefined();
  });

  it("rejects missing evidence, foreign repository and another receipt", () => {
    const prompt = buildHandoffPrompt(pending).trim();
    expect(observedHandoff(pending, binding, undefined)).toBeNull();
    expect(observedHandoff(pending, { ...binding, repo: "other/project" }, prompt)).toBeNull();
    const other = { ...pending, handoffReceipt: "pending:other" };
    expect(observedHandoff(pending, binding, buildHandoffPrompt(other).trim())).toBeNull();
  });

  it("does not restart a deliberately paused submitted handoff", () => {
    const paused = { ...pending, handoffPending: false, pauseReason: "Paused by you" };
    expect(observedHandoff(paused, binding, buildHandoffPrompt(paused).trim())).toEqual(paused);
  });
});

describe("preallocated handoff storage and transcript integration", () => {
  const destination = "98765432-1234-1234-1234-123456789abc";
  const scoped = { ...binding, scope: `${location.origin}/` };

  function mountUser(id: string, text: string): void {
    document.body.innerHTML = `<main data-chatgpt-conversation-selection-target="${id}">
      <div data-message-author-role="user" data-message-id="seed"></div>
    </main>`;
    document.querySelector('[data-message-author-role="user"]')!.textContent = text;
  }

  beforeEach(async () => {
    installChromeMock();
    vi.useFakeTimers();
    history.replaceState(null, "", `/c/${destination}`);
    document.body.innerHTML = "<main></main>";
    await saveRun(pending);
  });

  afterEach(() => {
    vi.useRealTimers();
    history.replaceState(null, "", "/");
    document.body.innerHTML = "";
  });

  it("recovers after the native transcript hydrates", async () => {
    const recovery = recoverPreallocatedHandoff(scoped, location.href, "tab-a");
    await vi.advanceTimersByTimeAsync(500);
    mountUser(destination, buildHandoffPrompt(pending).trim());
    await vi.advanceTimersByTimeAsync(500);
    expect(await recovery).toBe(true);
    expect(await loadRun(binding.pendingId)).toBeNull();
    expect(await loadRun(destination)).toMatchObject({
      repo: binding.repo,
      status: "streaming",
      handoffPending: false,
    });
  });

  it("recognizes a transferred checkpoint after an interrupted pointer cleanup", async () => {
    mountUser(destination, buildHandoffPrompt(pending).trim());
    expect(await recoverPreallocatedHandoff(scoped, location.href, "tab-a")).toBe(true);
    const saved = await loadRun(destination);
    expect(saved?.handoffReceipt).toBe(binding.pendingId);
    expect(await recoverPreallocatedHandoff(scoped, location.href, "tab-b")).toBe(true);
    expect(await loadRun(destination)).toEqual(saved);
    expect(await loadRun(binding.pendingId)).toBeNull();
  });

  it("preserves an existing destination checkpoint", async () => {
    const existing = { ...newRunState(destination, 10), idea: "existing draft" };
    await saveRun(existing);
    mountUser(destination, buildHandoffPrompt(pending).trim());
    expect(await recoverPreallocatedHandoff(scoped, location.href, "tab-a")).toBe(false);
    expect(await loadRun(destination)).toEqual(existing);
    expect(await loadRun(binding.pendingId)).not.toBeNull();
  });

  it("never adopts an unrelated user turn in the same scope", async () => {
    mountUser(destination, "unrelated conversation");
    expect(await recoverPreallocatedHandoff(scoped, location.href, "tab-a")).toBe(false);
    expect(await loadRun(binding.pendingId)).not.toBeNull();
    expect(await loadRun(destination)).toBeNull();
  });

  it("cancels hydration on page suspension even when the URL does not change", async () => {
    let active = true;
    const recovery = recoverPreallocatedHandoff(scoped, location.href, "tab-a", () => active);
    await vi.advanceTimersByTimeAsync(500);
    active = false;
    mountUser(destination, buildHandoffPrompt(pending).trim());
    await vi.advanceTimersByTimeAsync(500);
    expect(await recovery).toBe(false);
    expect(await loadRun(binding.pendingId)).not.toBeNull();
    expect(await loadRun(destination)).toBeNull();
  });

  it("abandons hydration when navigation changes", async () => {
    const recovery = recoverPreallocatedHandoff(scoped, location.href, "tab-a");
    await vi.advanceTimersByTimeAsync(500);
    history.replaceState(null, "", "/");
    await vi.advanceTimersByTimeAsync(500);
    expect(await recovery).toBe(false);
    expect(await loadRun(binding.pendingId)).not.toBeNull();
    expect(await loadRun(destination)).toBeNull();
  });
});

describe("interrupted handoff preparation", () => {
  const sourceId = "12345678-1234-1234-1234-123456789abc";
  const href = `https://chatgpt.com/c/${sourceId}`;
  const preparing = {
    ...binding,
    sourceId,
    scope: "https://chatgpt.com/",
    stage: "preparing" as const,
    sourceUpdatedAt: 10,
  };
  const paused = {
    ...source,
    conversationId: sourceId,
    status: "paused" as const,
    handoffStarted: true,
    pauseReason: ROLLOVER_PAUSE_REASON,
    updatedAt: 10,
  };

  beforeEach(() => installChromeMock());

  it("retries only the original unchanged automatically paused source", () => {
    expect(canRetryPreparation(preparing, paused, href)).toBe(true);
    expect(canRetryPreparation(preparing, { ...paused, updatedAt: 11 }, href)).toBe(false);
    expect(canRetryPreparation(preparing, { ...paused, pauseReason: "Paused by you" }, href)).toBe(
      false,
    );
    expect(canRetryPreparation({ ...preparing, stage: "ready" }, paused, href)).toBe(true);
    expect(canRetryPreparation(binding, paused, href)).toBe(false);
    expect(canRetryPreparation(preparing, paused, preparing.scope)).toBe(false);
  });

  it("creates a missing checkpoint once and reuses an already saved successor", async () => {
    await saveRun(paused);
    expect(await acquireTabLock(sourceId, "tab-a")).toBe(true);
    expect(await ensurePreparedCheckpoint(preparing, paused, "tab-a")).toBe(true);
    const saved = await loadRun(preparing.pendingId);
    expect(saved?.handoffReceipt).toBe(preparing.pendingId);
    expect(await ensurePreparedCheckpoint(preparing, paused, "tab-a")).toBe(true);
    expect(await loadRun(preparing.pendingId)).toEqual(saved);
  });

  it("resumes a ready checkpoint only while its unsent successor still exists", async () => {
    await saveRun(paused);
    expect(await acquireTabLock(sourceId, "tab-a")).toBe(true);
    const ready = { ...preparing, stage: "ready" as const };
    expect(await ensurePreparedCheckpoint(ready, paused, "tab-a")).toBe(false);
    expect(await loadRun(ready.pendingId)).toBeNull();
    expect(await ensurePreparedCheckpoint(preparing, paused, "tab-a")).toBe(true);
    const saved = await loadRun(ready.pendingId);
    expect(await ensurePreparedCheckpoint(ready, paused, "tab-a")).toBe(true);
    expect(await loadRun(ready.pendingId)).toEqual(saved);
  });

  it("does not replace a successor that has already started", async () => {
    const started = { ...pending, status: "streaming" as const, handoffPending: false };
    await saveRun(started);
    expect(await ensurePreparedCheckpoint(preparing, paused, "tab-a")).toBe(false);
    expect(await loadRun(preparing.pendingId)).toEqual(started);
  });
});
