import { afterEach, describe, expect, it, vi } from "vitest";
import { composerMatchesPrompt, insertPrompt } from "../src/content/composer";

function mountComposer(content: string): HTMLElement {
  document.body.innerHTML = '<main><div id="prompt-textarea" contenteditable="true"></div></main>';
  const el = document.getElementById("prompt-textarea")!;
  el.textContent = content;
  return el;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("staged composer recovery", () => {
  it("reuses an identical staged prompt without writing to the editor", async () => {
    const el = mountComposer("Continue the current task.");
    const input = vi.fn();
    el.addEventListener("input", input);
    expect(await insertPrompt("Continue the current task.")).toEqual({
      ok: true,
      strategy: "staged",
    });
    expect(input).not.toHaveBeenCalled();
    expect(el.textContent).toBe("Continue the current task.");
  });

  it("preserves an unrelated draft of equal length", async () => {
    const el = mountComposer("user draft");
    expect(await insertPrompt("other text")).toEqual({
      ok: false,
      error: "the composer has your draft in it",
    });
    expect(el.textContent).toBe("user draft");
  });

  it("preserves paragraph boundaries including blank lines", () => {
    const el = mountComposer("");
    for (const text of ["first", "", "second"]) {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      el.appendChild(paragraph);
    }
    expect(composerMatchesPrompt("first\r\n\r\nsecond")).toBe(true);
    expect(composerMatchesPrompt("firstsecond")).toBe(false);
    expect(composerMatchesPrompt("first\nsecond")).toBe(false);
  });

  it("does not touch a staged prompt after cancellation", async () => {
    const el = mountComposer("continue");
    expect(await insertPrompt("continue", () => true)).toEqual({
      ok: false,
      error: "insert cancelled",
    });
    expect(el.textContent).toBe("continue");
  });
});
