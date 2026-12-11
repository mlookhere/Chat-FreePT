import { describe, expect, it } from "vitest";
import { buildHandoffPrompt } from "../src/common/prompts";
import { newRunState, prepareConversationHandoff } from "../src/common/state-machine";
import { observedHandoff } from "../src/content/handoff-recovery";

const binding = {
  pendingId: "pending:receipt",
  sourceId: "source",
  scope: "https://chatgpt.com/g/g-p-example/project",
  repo: "owner/project",
};
const source = {
  ...newRunState("source", 1),
  repo: binding.repo,
  phase: "developing" as const,
};
const pending = prepareConversationHandoff(source, binding.pendingId, 2);

describe("preallocated handoff evidence", () => {
  it("attaches to a submitted handoff instead of sending the seed again", () => {
    const prompt = buildHandoffPrompt(pending).trim();
    expect(prompt).toContain(binding.pendingId);
    expect(observedHandoff(pending, binding, prompt)).toMatchObject({
      conversationId: binding.pendingId,
      status: "streaming",
      handoffPending: false,
    });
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
