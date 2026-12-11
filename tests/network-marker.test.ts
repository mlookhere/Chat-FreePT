import { describe, expect, it } from "vitest";
import { parseMarker } from "../src/common/marker";
import { extractNetworkMarker, hasTerminalSseFrame } from "../src/page/network-marker";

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

  function sse(...frames: unknown[]): string {
    return frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]";
  }

  function snapshot(text: string, role = "assistant", channel = "final") {
    return {
      message: {
        author: { role },
        recipient: "all",
        channel,
        content: { content_type: "text", parts: [text] },
      },
    };
  }

  it("reassembles explicit assistant text append patches split across SSE records", () => {
    const raw = sse(
      snapshot("Done.\nCHATFREEPT_STA"),
      { p: "/message/content/parts/0", o: "append", v: "TUS: Needs " },
      { p: "/message/content/parts/0", o: "append", v: "input\nV: 1\nNOTE: choose" },
    );
    expect(extractNetworkMarker(raw)?.status).toBe("NEEDS_INPUT");
    expect(extractNetworkMarker(raw)?.note).toBe("choose");
  });

  it("ignores protocol examples inside tool and non-final assistant messages", () => {
    const example = "CHATFREEPT_STATUS: Complete\nV: 1";
    expect(extractNetworkMarker(sse(snapshot(example, "tool")))).toBeNull();
    expect(extractNetworkMarker(sse(snapshot(example, "assistant", "analysis")))).toBeNull();
    expect(extractNetworkMarker(sse({ tool_result: { text: example } }))).toBeNull();
  });

  it("does not replay a marker from a superseded assistant snapshot", () => {
    const raw = sse(snapshot("CHATFREEPT_STATUS: Continue"), snapshot("No checkpoint."));
    expect(extractNetworkMarker(raw)).toBeNull();
  });

  it("does not attach unassociated append patches to legacy or tool text", () => {
    const patch = { p: "/message/content/parts/0", o: "append", v: "TUS: Complete" };
    expect(extractNetworkMarker(sse({ text: "CHATFREEPT_STA" }, patch))).toBeNull();
    expect(extractNetworkMarker(sse(snapshot("CHATFREEPT_STA", "tool"), patch))).toBeNull();
  });
});

describe("SSE terminal frame detection", () => {
  it.each([
    ["data: [DONE]", true],
    ["data: [DONE]\r\n\r\n", true],
    ['data: {"text":"[DONE]"}\n', false],
    ["data: [DONE]\n\ndata: partial", false],
    ["data: partial", false],
    ["", false],
  ])("classifies terminal framing: %j", (raw, expected) => {
    expect(hasTerminalSseFrame(raw)).toBe(expected);
  });
});
