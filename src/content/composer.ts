import { log } from "../common/log";
import { composerHasProtectedContent, query, require_ } from "./selectors";

export interface InsertResult {
  ok: boolean;
  strategy?: string;
  error?: string;
  verification?: {
    expectedLength: number;
    actualLength: number;
    whitespaceMatch: boolean;
  };
}

export type PromptFormatting = boolean | { verbatim: string };

const NEVER_CANCEL = (): boolean => false;
const INSERT_SETTLE_MS = 750;

function normalized(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, "");
}

export function composerText(): string {
  const el = query("composer") as HTMLElement | null;
  return el ? readComposer(el) : "";
}

export function composerIsEmpty(): boolean {
  const editor = query("composer");
  if (!editor) return true;
  if (composerHasProtectedContent(editor)) return false;
  return normalized(composerText()).length === 0;
}

function readInline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (!(node instanceof Element)) return "";
  if (node.tagName === "BR") {
    return node.classList.contains("ProseMirror-trailingBreak") ? "" : "\n";
  }
  return Array.from(node.childNodes, readInline).join("");
}

function readBlock(node: Node): string {
  if (node.childNodes.length === 1 && node.firstChild instanceof HTMLBRElement) return "";
  return readInline(node);
}

function readComposer(el: HTMLElement): string {
  // ProseMirror can represent line breaks with paragraphs or inline hardBreak nodes.
  const nodes = Array.from(el.childNodes);
  if (
    nodes.length &&
    nodes.every((node) => node instanceof HTMLElement && /^(P|DIV)$/.test(node.tagName))
  ) {
    return nodes.map(readBlock).join("\n");
  }
  return el.innerText ?? el.textContent ?? "";
}

function canonicalPrompt(text: string, protocolFormatting: boolean): string {
  const canonical = text
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .trim();
  return protocolFormatting ? canonical.replace(/\s+/g, " ") : canonical;
}

/** Match a unique protected span at its original position in the reflowed protocol. */
function matchesVerbatim(actual: string, expected: string, verbatim: string): boolean {
  const brief = canonicalPrompt(verbatim, false);
  const start = expected.indexOf(brief);
  if (!brief || start < 0 || start !== expected.lastIndexOf(brief)) return false;
  const prefix = canonicalPrompt(expected.slice(0, start), true);
  const suffix = canonicalPrompt(expected.slice(start + brief.length), true);
  for (let pos = actual.indexOf(brief); pos >= 0; pos = actual.indexOf(brief, pos + 1)) {
    if (
      canonicalPrompt(actual.slice(0, pos), true) === prefix &&
      canonicalPrompt(actual.slice(pos + brief.length), true) === suffix
    ) {
      return true;
    }
  }
  return false;
}

/** Generated protocol instructions tolerate whitespace reflow, never lost words. */
export function composerMatchesPrompt(
  text: string,
  protocolFormatting: PromptFormatting = false,
): boolean {
  const expected = canonicalPrompt(text, false);
  const actual = canonicalPrompt(composerText(), false);
  if (!expected) return false;
  if (actual === expected) return true;
  if (!protocolFormatting) return false;
  if (canonicalPrompt(actual, true) !== canonicalPrompt(expected, true)) return false;
  return (
    protocolFormatting === true || matchesVerbatim(actual, expected, protocolFormatting.verbatim)
  );
}

function focusComposer(el: HTMLElement): void {
  el.focus();
  const selection = window.getSelection();
  if (selection) {
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    selection.addRange(range);
  }
}

export interface NativeDraft {
  editor: HTMLElement;
  form: HTMLFormElement;
  text: string;
  html: string;
}

/** Only plain text can be represented by the durable message queue. */
export function captureNativeDraft(): NativeDraft | null {
  const editor = query("composer");
  const form = editor?.closest("form");
  if (!(editor instanceof HTMLElement) || !form || composerHasProtectedContent(editor)) return null;
  const text = readComposer(editor);
  if (!text.trim()) return null;
  return { editor, form, text, html: editor.innerHTML };
}

export function sameNativeDraft(a: NativeDraft, b: NativeDraft): boolean {
  return a.editor === b.editor && a.form === b.form && a.text === b.text && a.html === b.html;
}

/** Never clear a replacement editor, new edits, or newly attached files. */
export function clearNativeDraft(draft: NativeDraft): boolean {
  const current = captureNativeDraft();
  if (!current || !sameNativeDraft(current, draft)) return false;
  const selection = window.getSelection();
  if (!selection) return false;
  try {
    draft.editor.focus();
    const range = document.createRange();
    range.selectNodeContents(draft.editor);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("delete");
    return query("composer") === draft.editor && composerIsEmpty();
  } catch {
    return false;
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
}

/**
 * Primary strategy: a synthetic paste with plain-text and escaped paragraph HTML.
 * ProseMirror can preserve blank lines through HTML parsing and update its editor state
 * without touching the user's actual clipboard.
 */
function pasteInsert(el: HTMLElement, text: string): boolean {
  try {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    data.setData("text/html", promptParagraphs(text).innerHTML);
    const event = new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(event);
    return true;
  } catch (err) {
    log.debug("pasteInsert unavailable", err);
    return false;
  }
}

/** Fallback: execCommand drives the beforeinput path ProseMirror also understands. */
function execInsert(el: HTMLElement, text: string): boolean {
  try {
    focusComposer(el);
    return document.execCommand("insertText", false, text);
  } catch (err) {
    log.debug("execInsert failed", err);
    return false;
  }
}

/** Preserve empty paragraphs instead of letting plain-text paste collapse blank lines. */
function promptParagraphs(text: string): HTMLElement {
  const container = document.createElement("div");
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const paragraph = document.createElement("p");
    if (line) paragraph.textContent = line;
    else paragraph.appendChild(document.createElement("br"));
    container.appendChild(paragraph);
  }
  return container;
}

/** Last resort: write paragraph nodes directly and tell React via an input event. */
function domInsert(el: HTMLElement, text: string): boolean {
  try {
    el.replaceChildren(...promptParagraphs(text).childNodes);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    return true;
  } catch (err) {
    log.debug("domInsert failed", err);
    return false;
  }
}

const STRATEGIES: [string, (el: HTMLElement, text: string) => boolean][] = [
  ["paste", pasteInsert],
  ["execCommand", execInsert],
  ["dom", domInsert],
];

function extensionFieldFocused(): boolean {
  const active = document.activeElement;
  return (
    (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
    active.closest("#cfpt-overlay-root") !== null
  );
}

export async function insertPrompt(
  text: string,
  isCancelled: () => boolean = NEVER_CANCEL,
  protocolFormatting: PromptFormatting = false,
): Promise<InsertResult> {
  if (isCancelled()) return { ok: false, error: "insert cancelled" };

  let el: HTMLElement;
  try {
    el = (await require_("composer", 8000)) as HTMLElement;
  } catch {
    return { ok: false, error: "composer not found" };
  }
  if (isCancelled()) return { ok: false, error: "insert cancelled" };

  if (extensionFieldFocused()) return { ok: false, error: "finish editing the FreePT field" };
  if (composerHasProtectedContent(el)) {
    return { ok: false, error: "chat contains attachments or rich content; draft preserved" };
  }
  if (composerMatchesPrompt(text, protocolFormatting)) return { ok: true, strategy: "staged" };
  if (!composerIsEmpty()) return { ok: false, error: "the composer has your draft in it" };

  return tryInsertionStrategies(el, text, isCancelled, protocolFormatting);
}

async function tryInsertionStrategies(
  el: HTMLElement,
  text: string,
  isCancelled: () => boolean,
  protocolFormatting: PromptFormatting,
): Promise<InsertResult> {
  for (const [name, strategy] of STRATEGIES) {
    const result = await attemptInsertion(
      el,
      text,
      name,
      strategy,
      isCancelled,
      protocolFormatting,
    );
    if (result) return result;
  }
  return { ok: false, error: "no insertion strategy stuck" };
}

async function attemptInsertion(
  el: HTMLElement,
  text: string,
  name: string,
  strategy: (el: HTMLElement, text: string) => boolean,
  isCancelled: () => boolean,
  protocolFormatting: PromptFormatting,
): Promise<InsertResult | null> {
  if (isCancelled()) return { ok: false, error: "insert cancelled" };
  if (extensionFieldFocused()) return { ok: false, error: "finish editing the FreePT field" };
  focusComposer(el);
  await nextFrame();
  if (isCancelled()) return { ok: false, error: "insert cancelled" };
  if (extensionFieldFocused()) return { ok: false, error: "finish editing the FreePT field" };
  if (query("composer") !== el || !composerIsEmpty()) {
    return { ok: false, error: "composer changed before insertion" };
  }
  const attempted = strategy(el, text);
  return verifyInsertion(el, text, name, attempted, isCancelled, protocolFormatting);
}

async function verifyInsertion(
  el: HTMLElement,
  text: string,
  name: string,
  attempted: boolean,
  isCancelled: () => boolean,
  protocolFormatting: PromptFormatting,
): Promise<InsertResult | null> {
  const deadline = Date.now() + (attempted ? INSERT_SETTLE_MS : 50);
  do {
    await nextFrame();
    if (isCancelled()) return { ok: false, error: "insert cancelled" };
    if (query("composer") !== el) return { ok: false, error: "composer replaced during insertion" };
    if (composerHasProtectedContent(el)) {
      return { ok: false, error: "chat contains attachments or rich content; draft preserved" };
    }
    if (composerMatchesPrompt(text, protocolFormatting)) {
      log.debug(`insertPrompt ok via ${name}`);
      return { ok: true, strategy: name };
    }
  } while (Date.now() < deadline);

  if (!composerIsEmpty()) {
    const actual = composerText();
    return {
      ok: false,
      error: "incomplete insertion; draft preserved",
      verification: {
        expectedLength: text.length,
        actualLength: actual.length,
        whitespaceMatch: canonicalPrompt(actual, true) === canonicalPrompt(text, true),
      },
    };
  }
  return null;
}

function sendButtonReady(): HTMLButtonElement | null {
  const editor = query("composer");
  const form = editor?.closest("form");
  const btn = query("sendButton", form ?? document);
  if (!(btn instanceof HTMLButtonElement)) return null;
  if (form && btn.form !== form) return null;
  if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return null;
  return btn;
}

function waitFor<T>(
  probe: () => T | null,
  timeoutMs: number,
  pollMs = 150,
  isCancelled: () => boolean = NEVER_CANCEL,
): Promise<T | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const attempt = (): void => {
      if (isCancelled()) {
        resolve(null);
        return;
      }
      const value = probe();
      if (value !== null) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(attempt, pollMs);
    };
    attempt();
  });
}

function sendBlockReason(editor: Element, isStreaming: () => boolean): string | null {
  if (composerHasProtectedContent(editor)) {
    return "chat contains attachments or rich content; draft preserved";
  }
  if (extensionFieldFocused()) return "finish editing the FreePT field";
  if (isStreaming()) return "generation already in progress";
  return null;
}

function stagedSendBlockReason(
  button: HTMLButtonElement,
  editor: Element | null,
  matchesPrompt: () => boolean,
  isStreaming: () => boolean,
): string | null {
  if (sendButtonReady() !== button) return "send button changed";
  if (!editor || !matchesPrompt()) {
    return "staged prompt changed; draft preserved";
  }
  return sendBlockReason(editor, isStreaming);
}

function sendConfirmed(editor: Element | null, isStreaming: () => boolean): true | null {
  return isStreaming() || (query("composer") === editor && composerIsEmpty()) ? true : null;
}

function prepareSendRetry(
  button: HTMLButtonElement,
  editor: Element | null,
  matchesPrompt: () => boolean,
  isStreaming: () => boolean,
): string | null {
  if (query("composer") !== editor || !matchesPrompt()) {
    return "send not confirmed; composer changed";
  }
  log.warn("send click did not take; escaping popovers and retrying once");
  const blocked = stagedSendBlockReason(button, editor, matchesPrompt, isStreaming);
  if (blocked) return blocked;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  (query("composer") as HTMLElement | null)?.focus();
  return null;
}

export interface SendResult {
  ok: boolean;
  error?: string;
}

/**
 * Click send and confirm the message actually left the composer. A model-picker popover
 * or upload menu can silently swallow the click, so one Escape-and-retry is built in.
 */
export async function clickSend(
  prompt: string,
  isStreaming: () => boolean,
  isCancelled: () => boolean = NEVER_CANCEL,
  authorizeSend: () => Promise<boolean> = async () => true,
  protocolFormatting: PromptFormatting = false,
): Promise<SendResult> {
  const matchesPrompt = (): boolean => composerMatchesPrompt(prompt, protocolFormatting);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (isCancelled()) return { ok: false, error: "send cancelled" };
    const btn = await waitFor(sendButtonReady, 8000, 150, isCancelled);
    if (isCancelled()) return { ok: false, error: "send cancelled" };
    if (!btn) return { ok: false, error: "send button never became ready" };
    if (!(await authorizeSend()) || isCancelled()) {
      return { ok: false, error: "send ownership unavailable" };
    }
    const editor = query("composer");
    const blocked = stagedSendBlockReason(btn, editor, matchesPrompt, isStreaming);
    if (blocked) return { ok: false, error: blocked };

    // Native activation runs ChatGPT's click handler and the form's default submit action.
    // requestSubmit() alone bypasses button click handlers.
    btn.click();
    const confirmed = await waitFor(
      () => sendConfirmed(editor, isStreaming),
      5000,
      150,
      isCancelled,
    );
    if (isCancelled()) return { ok: false, error: "send cancelled" };
    if (confirmed) return { ok: true };
    const retryBlocked = prepareSendRetry(btn, editor, matchesPrompt, isStreaming);
    if (retryBlocked) return { ok: false, error: retryBlocked };
  }
  return { ok: false, error: "send click did not take after retry" };
}
