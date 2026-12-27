import { parseMarker } from "../common/marker";
import type { Marker } from "../common/types";
import { normalizeRepositoryInput } from "../common/repository";
import { conversationIdFromUrl } from "./navigation";
import { query, queryAll, queryLast } from "./selectors";

export interface AssistantMessage {
  el: HTMLElement;
  text: string;
  /** Stable across DOM re-renders/reloads when ChatGPT exposes a turn/message id. */
  key: string;
  marker?: Marker;
}

/**
 * The newest assistant message. Long conversations virtualize older turns away, so only
 * ever read from the end — the last turn is always mounted.
 */
export function lastAssistantMessage(): AssistantMessage | null {
  const el = queryLast("assistantMessage") as HTMLElement | null;
  if (!el) return null;
  const text = el.innerText ?? el.textContent ?? "";
  const marker = nativeStatusMarker(el);
  return { el, text, key: assistantMessageKey(el, text), ...(marker ? { marker } : {}) };
}

function nativeStatusMarker(el: HTMLElement): Marker | null {
  const blocks = el.querySelectorAll<HTMLElement>(
    '[data-code-block-source] code, pre code, code.language-chatfreept, code[data-language="chatfreept"], [data-code-block-source]:not(:has(code)), pre:not(:has(code))',
  );
  for (const block of Array.from(blocks).reverse()) {
    const text = (block.innerText ?? block.textContent ?? "").trim();
    if (/^CHATFREEPT_STATUS\s*:/i.test(text)) return parseMarker(text);
  }
  return null;
}

/** Recover only a completed assistant checkpoint from the currently bound transcript. */
export function completedCheckpoint(conversationId: string): AssistantMessage | null {
  if (lastMessageRole() !== "assistant") return null;
  const message = lastAssistantMessage();
  if (!message?.marker) return null;
  const transcript = message.el.closest("[data-chatgpt-conversation-selection-target]");
  if (transcript?.getAttribute("data-chatgpt-conversation-selection-target") !== conversationId) {
    return null;
  }
  return message.el.closest('[data-talvt-turn-state="complete"]') ? message : null;
}

/**
 * Discover a repository for an unbound project form, not an automation checkpoint.
 * A later ordinary turn does not erase the most recent protocol block.
 */
export function latestRepository(conversationId: string): string | null {
  if (query("stopButton") || toolCallIndicatorVisible()) return null;
  for (const el of queryAll("assistantMessage").reverse()) {
    if (!(el instanceof HTMLElement)) continue;
    const marker = nativeStatusMarker(el);
    if (!marker) continue;
    if (!repositorySourceMatches(el, conversationId)) return null;
    if (marker.version !== 1 || !marker.phase || !marker.note) return null;
    return normalizeRepositoryInput(marker.repo ?? "");
  }
  return null;
}

function repositorySourceMatches(el: HTMLElement, conversationId: string): boolean {
  const state = el.closest("[data-talvt-turn-state]")?.getAttribute("data-talvt-turn-state");
  if (state && state !== "complete") return false;
  const transcript = el.closest("[data-chatgpt-conversation-selection-target]");
  if (transcript) {
    return transcript.getAttribute("data-chatgpt-conversation-selection-target") === conversationId;
  }
  // Older layouts lack the transcript ID. Only prefill on the current permanent
  // route, within a native conversation turn; never use this as delivery evidence.
  return (
    conversationIdFromUrl(location.href) === conversationId &&
    !assistantMessageKey(el, "").startsWith("text:")
  );
}

export function lastUserMessageText(): string | null {
  const el = queryLast("userMessage") as HTMLElement | null;
  if (!el) return null;
  const text = (el.innerText ?? el.textContent ?? "").trim();
  return text || null;
}

/** Require an actual native turn identity in the selected conversation, not a text hash. */
export function lastBoundUserMessage(conversationId: string): { key: string; text: string } | null {
  const el = queryLast("userMessage");
  if (!(el instanceof HTMLElement)) return null;
  const transcript = el.closest("[data-chatgpt-conversation-selection-target]");
  if (transcript?.getAttribute("data-chatgpt-conversation-selection-target") !== conversationId) {
    return null;
  }
  const messageId = el.closest("[data-message-id]")?.getAttribute("data-message-id");
  const turnId = el.closest("[data-turn-key]")?.getAttribute("data-turn-key");
  const key = messageId ? `message:${messageId}` : turnId ? `turn:${turnId}` : null;
  return key ? { key, text: (el.innerText ?? el.textContent ?? "").trim() } : null;
}

export function lastMessageRole(): "assistant" | "user" | null {
  const assistant = queryLast("assistantMessage") as HTMLElement | null;
  const user = queryLast("userMessage") as HTMLElement | null;
  if (!assistant && !user) return null;
  if (!assistant) return "user";
  if (!user) return "assistant";
  const order = assistant.compareDocumentPosition(user);
  return order & Node.DOCUMENT_POSITION_FOLLOWING ? "user" : "assistant";
}

/** A visible tool-call indicator inside the newest assistant turn (MCP calls stall output). */
export function toolCallIndicatorVisible(): boolean {
  const turn = queryLast("assistantMessage") as HTMLElement | null;
  if (!turn || lastMessageRole() !== "assistant") return false;
  // Completed turns can retain tool cards and their loading attributes.
  // Native Stop and network events independently indicate active generation.
  if (turn.closest('[data-talvt-turn-state="complete"]')) return false;
  if (query("toolIndicator", turn)) return true;
  const probe = turn.parentElement ?? turn;
  const text = (probe.innerText ?? "").slice(0, 400);
  return /\b(Working|Running|Using|Calling|Searching|Reading|Talking to|Connecting)\b(\.\.\.|…)?/.test(
    text.split("\n")[0] ?? "",
  );
}

export function conversationRootEl(): HTMLElement {
  return (query("conversationRoot") as HTMLElement | null) ?? document.body;
}

function assistantMessageKey(el: HTMLElement, text: string): string {
  const directId = el.getAttribute("data-message-id");
  if (directId) return `message:${directId}`;

  const messageHost = el.closest<HTMLElement>("[data-message-id]");
  const hostId = messageHost?.getAttribute("data-message-id");
  if (hostId) return `message:${hostId}`;

  const nativeTurn = el.closest("[data-turn-key]")?.getAttribute("data-turn-key");
  if (nativeTurn) return `turn:${nativeTurn}`;

  const turn = el.closest<HTMLElement>('[data-testid^="conversation-turn"]');
  const turnId = turn?.getAttribute("data-testid");
  if (turnId) return `turn:${turnId}`;

  return `text:${fnv1a(text)}`;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
