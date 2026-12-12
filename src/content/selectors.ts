/**
 * The single owner of every selector pointed at chatgpt.com. Nothing else in the
 * extension may query the host page directly: the page's DOM is not ours, it changes
 * without notice, and when it does this registry is the one place to fix.
 */

export type TargetId =
  | "composer"
  | "composerHeader"
  | "composerSurface"
  | "composerForm"
  | "sendButton"
  | "stopButton"
  | "assistantMessage"
  | "userMessage"
  | "conversationRoot"
  | "regenerateButton"
  | "loginButton"
  | "pageAlert"
  | "toolIndicator";

export type GuideTargetId =
  "composerPlusButton" | "githubPermissionPrompt" | "githubPermissionContinueButton";

export interface Candidate {
  css: string;
  /** When present, css hits are filtered by visible text. */
  textRe?: RegExp;
}

interface Target {
  required: boolean;
  candidates: Candidate[];
}

const REGISTRY: Record<TargetId, Target> = {
  composer: {
    required: true,
    candidates: [
      {
        css: '[data-chatgpt-composer] [data-composer-input] [contenteditable]:not(:has([contenteditable="true"]))',
      },
      { css: 'form[data-chatgpt-composer] [contenteditable="true"]' },
      { css: "#prompt-textarea" },
      { css: '[data-chatgpt-composer] [data-composer-input] [role="textbox"]' },
      { css: 'form[data-chatgpt-composer] [role="textbox"]' },
      { css: 'div.ProseMirror[contenteditable="true"]' },
      { css: 'form[data-type="unified-composer"] [contenteditable="true"]' },
      { css: 'main [contenteditable="true"]' },
    ],
  },
  composerHeader: {
    required: false,
    candidates: [
      { css: "#thread-bottom [data-prompt-textarea-header]" },
      { css: "main [data-prompt-textarea-header]" },
      { css: "[data-prompt-textarea-header]" },
    ],
  },
  composerSurface: {
    required: false,
    candidates: [
      { css: "[data-chatgpt-composer] [data-composer-body]" },
      { css: "form[data-chatgpt-composer] [data-composer-body]" },
      { css: "[data-composer-body]" },
      { css: '#thread-bottom form[data-type="unified-composer"] [data-composer-surface="true"]' },
      { css: 'form[data-type="unified-composer"] [data-composer-surface="true"]' },
      { css: '[data-composer-surface="true"]' },
      { css: "form[data-chatgpt-composer]" },
      { css: 'form[data-type="unified-composer"]' },
    ],
  },
  composerForm: {
    required: false,
    candidates: [
      { css: "form[data-chatgpt-composer]" },
      { css: 'form[data-type="unified-composer"]' },
      { css: "#thread-bottom form" },
    ],
  },
  sendButton: {
    // ChatGPT intentionally omits Send while the composer is empty. clickSend() waits
    // for it after prompt insertion, so its idle absence is not a page-health failure.
    required: false,
    candidates: [
      { css: 'button[data-testid="send-button"]' },
      { css: 'button[aria-label="Send prompt"]' },
      { css: 'button[aria-label="Send"]' },
      { css: 'button[aria-label="Send message"]' },
      { css: 'button[title="Send"]' },
      {
        css: 'button#composer-submit-button:not([aria-label*="Stop" i]):not([aria-label*="Dictate" i]):not([aria-label*="Voice" i])',
      },
      { css: '[data-chatgpt-composer] button[type="submit"]' },
      { css: 'form[data-type="unified-composer"] button[type="submit"]' },
      { css: "form button", textRe: /^send$/i },
    ],
  },
  stopButton: {
    required: false,
    candidates: [
      { css: 'button[data-testid="stop-button"]' },
      { css: 'button[aria-label="Stop streaming"]' },
      { css: 'button[aria-label="Stop generating"]' },
      // Keep broad label fallbacks inside the composer so unrelated page controls cannot match.
      { css: '#thread-bottom form button[aria-label*="Stop"]' },
      { css: 'form[data-chatgpt-composer] button[aria-label*="Stop"]' },
      { css: 'form[data-type="unified-composer"] button[aria-label*="Stop"]' },
    ],
  },
  assistantMessage: {
    required: false,
    candidates: [
      { css: '[data-message-author-role="assistant"][data-message-id]' },
      { css: '[data-message-author-role="assistant"]' },
      { css: '[data-testid^="conversation-turn"][data-turn="assistant"] .agent-turn' },
      { css: '[data-testid^="conversation-turn"][data-turn="assistant"]' },
      { css: "[data-chatgpt-assistant-response]" },
      { css: '[data-turn-key]:has([data-conversation-role="assistant"])' },
    ],
  },
  userMessage: {
    required: false,
    candidates: [
      { css: '[data-message-author-role="user"][data-message-id]' },
      { css: '[data-message-author-role="user"]' },
      { css: '[data-testid^="conversation-turn"][data-turn="user"] .user-turn' },
      { css: '[data-testid^="conversation-turn"][data-turn="user"]' },
      { css: "[data-user-message-bubble]" },
      { css: '[data-turn-key]:has([data-conversation-role="user"])' },
    ],
  },
  conversationRoot: {
    required: true,
    candidates: [
      { css: "#thread" },
      { css: "[data-rail-chat-transcript]" },
      { css: "main#main" },
      { css: "main" },
      { css: "body" },
    ],
  },
  regenerateButton: {
    required: false,
    candidates: [
      { css: 'button[data-testid="regenerate-thread-error-button"]' },
      { css: "main button", textRe: /^(regenerate|try again)$/i },
    ],
  },
  loginButton: {
    required: false,
    candidates: [
      { css: '[data-testid="login-button"]' },
      { css: "button, a", textRe: /^log in$/i },
    ],
  },
  pageAlert: {
    required: false,
    candidates: [{ css: '[role="alert"], [class*="toast"]' }],
  },
  toolIndicator: {
    required: false,
    candidates: [{ css: '[data-testid*="tool"]' }],
  },
};

function matches(candidate: Candidate, root: ParentNode): Element[] {
  let found: Element[];
  try {
    found = Array.from(root.querySelectorAll(candidate.css));
  } catch {
    return [];
  }
  const visible = found.filter(paneVisible);
  if (!candidate.textRe) return visible;
  const re = candidate.textRe;
  return visible.filter((el) => re.test((el.textContent ?? "").trim()));
}

const ACTIVE_PAGE_ATTRIBUTE = "data-app-shell-active-page";

function paneVisible(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (!(current instanceof HTMLElement)) continue;
    if (current.hidden || current.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

/** Use the native app-shell selection before attempting legacy layout fallbacks. */
export function activeConversationRoot(): ParentNode | null {
  const pages = Array.from(document.querySelectorAll(`[${ACTIVE_PAGE_ATTRIBUTE}]`));
  if (pages.length > 0) {
    const active = pages.filter((page) => page.getAttribute(ACTIVE_PAGE_ATTRIBUTE) === "true");
    const page = active.length === 1 ? active[0] : undefined;
    return page && paneVisible(page) ? page : null;
  }
  const paneSelector =
    "form[data-chatgpt-composer], #prompt-textarea, [data-message-author-role], [data-rail-chat-transcript]";
  const panes = Array.from(document.querySelectorAll("main")).filter((pane) =>
    pane.querySelector(paneSelector),
  );
  if (panes.length === 0) return document;
  if (panes.length === 1) return panes[0] && paneVisible(panes[0]) ? document : null;
  const visible = panes.filter(paneVisible);
  return visible.length === 1 ? (visible[0] ?? null) : null;
}

function scopeRoot(root: ParentNode): ParentNode | null {
  return root === document ? activeConversationRoot() : root;
}

export interface Resolution {
  element: Element;
  candidateIndex: number;
}

export function resolve(id: TargetId, root: ParentNode = document): Resolution | null {
  const scope = scopeRoot(root);
  if (!scope) return null;
  const target = REGISTRY[id];
  for (let i = 0; i < target.candidates.length; i++) {
    const candidate = target.candidates[i];
    if (!candidate) continue;
    const found = matches(candidate, scope);
    const element = found[0];
    if (element) return { element, candidateIndex: i };
  }
  return null;
}

/** Protect user-owned attachments and non-plain editor nodes, including hidden uploads. */
export function composerHasProtectedContent(editor: Element): boolean {
  if (editor.querySelector(':not(p, div, br), [contenteditable="false"]')) return true;
  const form = editor.closest("form");
  if (!form) return false;
  for (const container of form.querySelectorAll("[data-composer-attachments]")) {
    if (container.childElementCount || container.textContent?.trim()) return true;
  }
  const files = form.querySelectorAll<HTMLInputElement>('input[type="file"]');
  return Array.from(files).some((input) => Boolean(input.files?.length));
}

export function query(id: TargetId, root: ParentNode = document): Element | null {
  return resolve(id, root)?.element ?? null;
}

/** All matches from the first viable candidate, preserving registry fallback order. */
export function queryAll(id: TargetId, root: ParentNode = document): Element[] {
  const scope = scopeRoot(root);
  if (!scope) return [];
  for (const candidate of REGISTRY[id].candidates) {
    const found = matches(candidate, scope);
    if (found.length > 0) return found;
  }
  return [];
}

/** Last match wins — used for "the newest assistant message". */
export function queryLast(id: TargetId, root: ParentNode = document): Element | null {
  const scope = scopeRoot(root);
  if (!scope) return null;
  const target = REGISTRY[id];
  for (const candidate of target.candidates) {
    const found = matches(candidate, scope);
    const last = found[found.length - 1];
    if (last) return last;
  }
  return null;
}

export function require_(id: TargetId, timeoutMs = 10000, pollMs = 200): Promise<Element> {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const attempt = (): void => {
      const el = query(id);
      if (el) {
        resolvePromise(el);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`selector target not found: ${id}`));
        return;
      }
      setTimeout(attempt, pollMs);
    };
    attempt();
  });
}

export interface HealthReport {
  missing: TargetId[];
  degraded: { id: TargetId; candidateIndex: number }[];
}

/** Run at mount, on navigation, and before every send; missing required targets pause the run. */
export function healthCheck(root: ParentNode = document): HealthReport {
  const missing: TargetId[] = [];
  const degraded: HealthReport["degraded"] = [];
  for (const id of Object.keys(REGISTRY) as TargetId[]) {
    const target = REGISTRY[id];
    const res = resolve(id, root);
    if (!res) {
      if (target.required) missing.push(id);
    } else if (res.candidateIndex > 0) {
      degraded.push({ id, candidateIndex: res.candidateIndex });
    }
  }
  return { missing, degraded };
}

/** Optional, text-aware targets used only by the composer integration and opt-in setup guide. */
const GUIDE_RESOLVERS: Record<GuideTargetId, () => HTMLElement | null> = {
  composerPlusButton,
  githubPermissionPrompt,
  githubPermissionContinueButton,
};

export function queryGuideTarget(id: GuideTargetId): HTMLElement | null {
  return GUIDE_RESOLVERS[id]();
}

function githubPermissionPrompt(): HTMLElement | null {
  return githubPermissionGate()?.prompt ?? null;
}

function githubPermissionContinueButton(): HTMLElement | null {
  return githubPermissionGate()?.button ?? null;
}

function githubPermissionGate(): { prompt: HTMLElement; button: HTMLElement } | null {
  const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
  for (const button of buttons) {
    if (!isVisible(button) || !/^continue$/i.test((button.textContent ?? "").trim())) continue;
    let current: HTMLElement | null = button.parentElement;
    for (let depth = 0; current && depth < 7; depth += 1, current = current.parentElement) {
      const text = (current.innerText ?? current.textContent ?? "").replace(/\s+/g, " ").trim();
      if (/github/i.test(text) && /(freept|mcp|connector|allow|permission|access)/i.test(text)) {
        return { prompt: current, button };
      }
    }
  }
  return null;
}

function isVisible(element: HTMLElement): boolean {
  if (element.hidden || element.getAttribute("aria-hidden") === "true") return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function composerPlusButton(): HTMLElement | null {
  const scope = activeConversationRoot();
  if (!scope) return null;
  const form = query("composerForm", scope);
  const root = form ?? scope;
  const selectors = [
    'button[data-testid="composer-plus-btn"]',
    'button[aria-label*="Add photos" i]',
    'button[aria-label*="Add files" i]',
    'button[aria-label*="Attach" i]',
    'button[aria-label*="Upload" i]',
  ];
  for (const css of selectors) {
    const found = Array.from(root.querySelectorAll<HTMLElement>(css)).find(paneVisible);
    if (found) return found;
  }
  return form ? (textElement(/^\+$/i, form, "button") as HTMLElement | null) : null;
}

function textElement(
  pattern: RegExp,
  root: ParentNode = document,
  css = "button, a, label, h1, h2, h3, h4, strong, span, div, p",
): Element | null {
  let nodes: Element[];
  try {
    nodes = Array.from(root.querySelectorAll(css));
  } catch {
    return null;
  }
  const matches = nodes.filter((element) => {
    if (element.getAttribute("aria-hidden") === "true") return false;
    return pattern.test((element.textContent ?? "").trim());
  });
  matches.sort(
    (a, b) =>
      a.children.length - b.children.length ||
      (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0),
  );
  return matches[0] ?? null;
}
