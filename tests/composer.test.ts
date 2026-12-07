import { afterEach, describe, expect, it, vi } from "vitest";
import { clickSend, composerMatchesPrompt, insertPrompt } from "../src/content/composer";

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

  it("recognizes inline hard breaks and ignores the ProseMirror trailing break", async () => {
    const el = mountComposer("");
    el.innerHTML = '<p>first<br>second<br class="ProseMirror-trailingBreak"></p>';
    expect(composerMatchesPrompt("first\nsecond")).toBe(true);
    expect(composerMatchesPrompt("firstsecond")).toBe(false);
    expect(await insertPrompt("first\nsecond")).toEqual({ ok: true, strategy: "staged" });
  });

  it("recognizes browser nonbreaking spaces without ignoring other text differences", () => {
    const el = mountComposer("");
    el.innerHTML = "<div>first&nbsp;line</div><div><br></div><div>last</div>";
    expect(composerMatchesPrompt("first line\n\nlast")).toBe(true);
    expect(composerMatchesPrompt("first line\nlast")).toBe(false);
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

describe("native form submission", () => {
  it("submits through the current native form with its actual submitter", async () => {
    document.body.innerHTML =
      '<main><form data-chatgpt-composer><div id="prompt-textarea" role="textbox" contenteditable="true">continue</div><button aria-label="Send" type="submit">Send</button></form></main>';
    const form = document.querySelector("form")!;
    const button = form.querySelector("button")!;
    const editor = document.getElementById("prompt-textarea")!;
    const click = vi.fn();
    const submit = vi.fn((event: Event) => {
      event.preventDefault();
      expect((event as SubmitEvent).submitter).toBe(button);
      editor.textContent = "";
    });
    button.addEventListener("click", click);
    form.addEventListener("submit", submit);

    expect(await clickSend(() => false)).toEqual({ ok: true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(click).not.toHaveBeenCalled();
  });
});
