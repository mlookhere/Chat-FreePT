import { describe, expect, it } from "vitest";
import { parseMarker } from "../src/common/marker";
import { extractNetworkMarker } from "../src/page/network-marker";

describe("network marker extraction", () => {
  it.each([
    ["Continue", "CONTINUE"],
    ["Needs input", "NEEDS_INPUT"],
    ["Plan ready", "PLAN_READY"],
    ["Testing", "TESTING"],
    ["Complete", "COMPLETE"],
    ["Error", "ERROR"],
    ["NEEDS_INPUT", "NEEDS_INPUT"],
    ["PLAN_READY", "PLAN_READY"],
  ])("recognizes %s consistently with native text", (label, status) => {
    const text = `CHATFREEPT_STATUS: ${label}\nV: 1\nREPO: owner/project\nNOTE: checkpoint`;
    const raw = `data: ${JSON.stringify({ text })}\n\ndata: [DONE]\n`;
    const marker = extractNetworkMarker(raw);
    expect(marker?.status).toBe(status);
    expect(parseMarker(marker?.text ?? "")).toEqual(parseMarker(text));
  });

  it("preserves every CI field through a JSON response and canonical serialization", () => {
    const text = [
      "Private surrounding prose",
      "CHATFREEPT_STATUS: Testing",
      "V: 1",
      "PHASE: Testing",
      "REPO: owner/project",
      "ITEM: 5/6",
      "NOTE: verify in Chrome",
      "BRANCH: work/42-test",
      "ISSUE: https://github.com/owner/project/issues/42",
      "PR: https://github.com/owner/project/pull/43",
      "CI: Passed",
      "CHECKS: 5/5 required gates",
      "ACTIONS: https://github.com/owner/project/actions/runs/123",
      "URL: https://github.com/owner/project",
    ].join("\n");
    const marker = extractNetworkMarker(JSON.stringify({ text }));
    expect(parseMarker(marker?.text ?? "")).toEqual(parseMarker(text));
    expect(marker?.text).not.toContain("Private surrounding prose");
  });

  it("selects the last status even when an earlier example uses a legacy value", () => {
    const text = "CHATFREEPT_STATUS: CONTINUE\nExample\nCHATFREEPT_STATUS: Needs input";
    expect(extractNetworkMarker(JSON.stringify({ text }))?.status).toBe("NEEDS_INPUT");
  });

  it("does not invent a marker for a markerless response", () => {
    expect(extractNetworkMarker('data: {"text":"ordinary reply"}\n\ndata: [DONE]')).toBeNull();
  });
});
