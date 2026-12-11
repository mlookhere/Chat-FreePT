import { beforeEach, describe, expect, it } from "vitest";
import {
  lastAssistantMessage,
  lastUserMessageText,
  toolCallIndicatorVisible,
} from "../src/content/transcript";

function mountAssistant(attrs: string, text: string): HTMLElement {
  document.body.innerHTML = `<main><div data-message-author-role="assistant" ${attrs}></div></main>`;
  const el = document.querySelector<HTMLElement>('[data-message-author-role="assistant"]');
  if (!el) throw new Error("assistant fixture missing");
  el.textContent = text;
  return el;
}

beforeEach(() => {
  document.body.innerHTML = "<main></main>";
});

describe("assistant transcript identity", () => {
  it("uses ChatGPT's message id when available", () => {
    mountAssistant('data-message-id="abc-123"', "hello");
    expect(lastAssistantMessage()).toMatchObject({
      text: "hello",
      key: "message:abc-123",
    });
  });

  it("uses the enclosing conversation turn id when the message id is absent", () => {
    document.body.innerHTML =
      '<main><div data-testid="conversation-turn-42"><div data-message-author-role="assistant">reply</div></div></main>';
    expect(lastAssistantMessage()?.key).toBe("turn:conversation-turn-42");
  });

  it("falls back to a deterministic text fingerprint", () => {
    const el = mountAssistant("", "same reply");
    const first = lastAssistantMessage()?.key;
    expect(first).toMatch(/^text:[0-9a-f]{8}$/);

    el.textContent = "same reply";
    expect(lastAssistantMessage()?.key).toBe(first);

    el.textContent = "different reply";
    expect(lastAssistantMessage()?.key).not.toBe(first);
  });
});

describe("user transcript context", () => {
  it("reads the newest user turn through the structural fallback", () => {
    document.body.innerHTML = `
      <main>
        <section data-testid="conversation-turn-1" data-turn="user">first instruction</section>
        <section data-testid="conversation-turn-2" data-turn="assistant">working</section>
        <section data-testid="conversation-turn-3" data-turn="user">latest user instruction</section>
      </main>`;
    expect(lastUserMessageText()).toBe("latest user instruction");
  });
});

describe("tool indicator lifecycle", () => {
  it("does not treat retained tool markup inside a completed turn as active", () => {
    document.body.innerHTML = `<main><section data-talvt-turn-state="complete">
      <div data-message-author-role="assistant"><div data-testid="tool-result" aria-busy="true">Working</div></div>
    </section></main>`;
    expect(toolCallIndicatorVisible()).toBe(false);
  });

  it("still detects a tool in the current unfinished assistant turn", () => {
    document.body.innerHTML = `<main><section data-talvt-turn-state="streaming">
      <div data-message-author-role="assistant"><div data-testid="tool-result" aria-busy="true">Working</div></div>
    </section></main>`;
    expect(toolCallIndicatorVisible()).toBe(true);
  });

  it("ignores a previous tool card once a new user turn appears", () => {
    document.body.innerHTML = `<main>
      <div data-message-author-role="assistant"><div data-testid="tool-result">Working</div></div>
      <div data-message-author-role="user">Next instruction</div>
    </main>`;
    expect(toolCallIndicatorVisible()).toBe(false);
  });
});
