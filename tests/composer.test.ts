import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHandoffPrompt, buildPlanPrompt } from "../src/common/prompts";
import { newRunState, prepareConversationHandoff } from "../src/common/state-machine";
import {
  clickSend,
  composerIsEmpty,
  composerMatchesPrompt,
  insertPrompt,
} from "../src/content/composer";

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

  it("does not steal focus from an editable FreePT field", async () => {
    const editor = mountComposer("");
    const controls = document.createElement("div");
    controls.id = "cfpt-overlay-root";
    const input = document.createElement("input");
    controls.append(input);
    document.body.append(controls);
    input.focus();
    expect(await insertPrompt("continue")).toEqual({
      ok: false,
      error: "finish editing the FreePT field",
    });
    expect(document.activeElement).toBe(input);
    expect(editor.textContent).toBe("");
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

describe("native multiline insertion", () => {
  function installPasteFixture(): void {
    class ClipboardData {
      private readonly entries = new Map<string, string>();
      setData(type: string, value: string): void {
        this.entries.set(type, value);
      }
      getData(type: string): string {
        return this.entries.get(type) ?? "";
      }
    }
    class PasteEvent extends Event {
      readonly clipboardData: ClipboardData;
      constructor(type: string, init: EventInit & { clipboardData: ClipboardData }) {
        super(type, init);
        this.clipboardData = init.clipboardData;
      }
    }
    vi.stubGlobal("DataTransfer", ClipboardData);
    vi.stubGlobal("ClipboardEvent", PasteEvent);
  }

  afterEach(() => vi.unstubAllGlobals());

  it("preserves blank lines and escaped literal markup through native paste", async () => {
    installPasteFixture();
    const editor = mountComposer("");
    const prompt = "first\n\n<owner/repo> & literal";
    editor.addEventListener("paste", (event) => {
      const data = (event as ClipboardEvent).clipboardData!;
      expect(data.getData("text/plain")).toBe(prompt);
      editor.innerHTML = data.getData("text/html");
    });
    expect(await insertPrompt(prompt)).toEqual({ ok: true, strategy: "paste" });
    expect(composerMatchesPrompt(prompt)).toBe(true);
    expect(editor.querySelector("owner")).toBeNull();
  });

  it("waits for a delayed native editor update without appending another prompt", async () => {
    vi.useFakeTimers();
    installPasteFixture();
    const editor = mountComposer("");
    const prompt = "Resume\n\nCurrent project";
    const paste = vi.fn((event: Event) => {
      const html = (event as ClipboardEvent).clipboardData!.getData("text/html");
      editor.textContent = "Resume";
      setTimeout(() => {
        editor.innerHTML = html;
      }, 250);
    });
    editor.addEventListener("paste", paste);
    const pending = insertPrompt(prompt);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ ok: true, strategy: "paste" });
    expect(paste).toHaveBeenCalledTimes(1);
    expect(composerMatchesPrompt(prompt)).toBe(true);
  });

  it.each([
    ["continuation", "Resume the project.\n\n  Verify the status."],
    [
      "initial planning",
      buildPlanPrompt({ idea: "build it", repo: "owner/project", templateRepo: "owner/template" }),
    ],
    [
      "rollover",
      buildHandoffPrompt(
        prepareConversationHandoff(
          { ...newRunState("source", 1), repo: "owner/project", phase: "developing" },
          "pending:receipt",
          2,
        ),
      ),
    ],
  ])("accepts native whitespace reflow for %s and activates Send once", async (_kind, prompt) => {
    installPasteFixture();
    document.body.innerHTML =
      '<main><form><div id="prompt-textarea" contenteditable="true"></div><button aria-label="Send" type="button">Send</button></form></main>';
    const editor = document.getElementById("prompt-textarea")!;
    const button = document.querySelector("button")!;
    editor.addEventListener("paste", () => {
      editor.textContent = prompt.replace(/\s+/g, " ");
    });
    const click = vi.fn(() => {
      editor.textContent = "";
    });
    button.addEventListener("click", click);
    const idle = (): boolean => false;

    expect(await insertPrompt(prompt, idle, true)).toEqual({ ok: true, strategy: "paste" });
    expect(composerMatchesPrompt(prompt)).toBe(false);
    expect(await clickSend(prompt, idle, idle, async () => true, true)).toEqual({ ok: true });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("rejects missing words and merged tokens even in protocol formatting mode", () => {
    const editor = mountComposer("Resume the project.");
    expect(composerMatchesPrompt("Resume the project. Verify the status.", true)).toBe(false);
    editor.textContent = "Resume theproject.";
    expect(composerMatchesPrompt("Resume the project.", true)).toBe(false);
  });

  it("preserves a truly incomplete insertion and does not send it", async () => {
    vi.useFakeTimers();
    installPasteFixture();
    const editor = mountComposer("");
    editor.addEventListener("paste", () => {
      editor.textContent = "Resume";
    });
    const pending = insertPrompt("Resume\n\nCurrent project");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({
      ok: false,
      error: "incomplete insertion; draft preserved",
      verification: { expectedLength: 23, actualLength: 6, whitespaceMatch: false },
    });
    expect(editor.textContent).toBe("Resume");
  });
});

describe("formatted planning briefs", () => {
  it("accepts wrapper reflow but preserves the user brief's line breaks and indentation", () => {
    const brief = "Example:\n  code line";
    const prompt = buildPlanPrompt({
      idea: brief,
      repo: "owner/project",
      templateRepo: "owner/template",
    });
    const editor = mountComposer(
      prompt
        .split(brief)
        .map((part) => part.replace(/\s+/g, " "))
        .join(brief),
    );
    const mode = { verbatim: brief };
    expect(composerMatchesPrompt(prompt, mode)).toBe(true);
    editor.textContent = prompt.replace(/\s+/g, " ");
    expect(composerMatchesPrompt(prompt, mode)).toBe(false);
    editor.textContent = prompt.replace("code line", "wrong line");
    expect(composerMatchesPrompt(prompt, mode)).toBe(false);
  });
});

describe("native form submission", () => {
  it("activates the Send button and submits the current form with its actual submitter", async () => {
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

    expect(await clickSend("continue", () => false)).toEqual({ ok: true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("honors a submit button whose native click handler owns submission", async () => {
    document.body.innerHTML =
      '<main><form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true"></div><button id="composer-submit-button" aria-label="Send prompt" type="submit">Send</button></form></main>';
    const form = document.querySelector("form")!;
    const editor = document.getElementById("prompt-textarea")!;
    const button = form.querySelector("button")!;
    const prompt = "Continue the existing project.\n\nResume from the checkpoint.";
    editor.textContent = prompt;
    const click = vi.fn((event: Event) => {
      event.preventDefault();
      expect(composerMatchesPrompt(prompt)).toBe(true);
      editor.textContent = "";
    });
    const submit = vi.fn((event: Event) => event.preventDefault());
    button.addEventListener("click", click);
    form.addEventListener("submit", submit);

    expect(await insertPrompt(prompt)).toEqual({ ok: true, strategy: "staged" });
    expect(await clickSend(prompt, () => false)).toEqual({ ok: true });
    expect(click).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(composerIsEmpty()).toBe(true);
  });
});

describe("native Send discovery", () => {
  it("prefers the explicitly labeled Send over a reused voice control id", async () => {
    document.body.innerHTML =
      '<main><form data-chatgpt-composer><div id="prompt-textarea" contenteditable="true">continue</div><button id="composer-submit-button" aria-label="Start voice mode" type="button"></button><button aria-label="Send" type="button"></button></form></main>';
    const voice = document.getElementById("composer-submit-button")!;
    const send = document.querySelector('[aria-label="Send"]')!;
    const editor = document.getElementById("prompt-textarea")!;
    const wrong = vi.fn();
    voice.addEventListener("click", wrong);
    send.addEventListener("click", () => {
      editor.textContent = "";
    });
    expect(await clickSend("continue", () => false)).toEqual({ ok: true });
    expect(wrong).not.toHaveBeenCalled();
  });
});

describe("send safety", () => {
  function mountSend(): { editor: HTMLElement; button: HTMLButtonElement } {
    document.body.innerHTML =
      '<main><form data-chatgpt-composer><div id="prompt-textarea" role="textbox" contenteditable="true">continue</div><button aria-label="Send" type="button">Send</button></form></main>';
    return {
      editor: document.getElementById("prompt-textarea")!,
      button: document.querySelector("button")!,
    };
  }

  it("does not insert or send when a native attachment is present", async () => {
    const { editor, button } = mountSend();
    const attachments = document.createElement("div");
    attachments.setAttribute("data-composer-attachments", "");
    attachments.append(document.createElement("span"));
    editor.closest("form")!.append(attachments);
    const click = vi.fn();
    button.addEventListener("click", click);
    editor.textContent = "";
    expect(composerIsEmpty()).toBe(false);
    expect(await insertPrompt("continue")).toEqual({
      ok: false,
      error: "chat contains attachments or rich content; draft preserved",
    });
    expect(editor.textContent).toBe("");
    editor.textContent = "continue";
    expect(await clickSend("continue", () => false)).toEqual({
      ok: false,
      error: "chat contains attachments or rich content; draft preserved",
    });
    expect(click).not.toHaveBeenCalled();
    expect(attachments.childElementCount).toBe(1);
  });

  it("does not send an inline rich node even when the visible text matches", async () => {
    const { editor, button } = mountSend();
    editor.innerHTML = "<p>continue<img alt='attachment'></p>";
    const click = vi.fn();
    button.addEventListener("click", click);
    expect(await clickSend("continue", () => false)).toEqual({
      ok: false,
      error: "chat contains attachments or rich content; draft preserved",
    });
    expect(click).not.toHaveBeenCalled();
    expect(editor.querySelector("img")).not.toBeNull();
  });

  it("does not submit an unrelated draft", async () => {
    const { editor, button } = mountSend();
    editor.textContent = "my draft";
    const click = vi.fn();
    button.addEventListener("click", click);

    expect(await clickSend("continue", () => false)).toEqual({
      ok: false,
      error: "staged prompt changed; draft preserved",
    });
    expect(click).not.toHaveBeenCalled();
    expect(editor.textContent).toBe("my draft");
  });

  it("does not submit when ownership is denied at the native send boundary", async () => {
    const { editor, button } = mountSend();
    const click = vi.fn();
    button.addEventListener("click", click);
    const deny = async (): Promise<boolean> => false;
    const idle = (): boolean => false;
    const result = await clickSend("continue", idle, idle, deny);
    expect(result.ok).toBe(false);
    expect(click).not.toHaveBeenCalled();
    expect(editor.textContent).toBe("continue");
  });

  it("uses a native non-submit Send button when present", async () => {
    const { editor, button } = mountSend();
    button.addEventListener("click", () => {
      editor.textContent = "";
    });
    expect(await clickSend("continue", () => false)).toEqual({ ok: true });
  });

  it("does not mistake a removed editor for a successful send", async () => {
    vi.useFakeTimers();
    const { editor, button } = mountSend();
    const click = vi.fn(() => editor.remove());
    button.addEventListener("click", click);

    const result = clickSend("continue", () => false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toEqual({
      ok: false,
      error: "send not confirmed; composer changed",
    });
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("does not retry after the draft changes", async () => {
    vi.useFakeTimers();
    const { editor, button } = mountSend();
    const click = vi.fn(() => {
      editor.textContent = "new draft";
    });
    button.addEventListener("click", click);

    const result = clickSend("continue", () => false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toEqual({
      ok: false,
      error: "send not confirmed; composer changed",
    });
    expect(click).toHaveBeenCalledTimes(1);
    expect(editor.textContent).toBe("new draft");
  });
});
