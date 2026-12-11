import { conversationIdFromUrl } from "../content/navigation";
import { extractNetworkMarker, hasTerminalSseFrame, type NetworkMarker } from "./network-marker";

const BRIDGE_SOURCE = "cfpt-chat-state-bridge";
const EVENT_VERSION = 1;

let installed = false;
const documentNonce = crypto.randomUUID();
let requestSeq = 0;

interface ChatStatePayload {
  version: number;
  event:
    | "generation-start"
    | "generation-complete"
    | "generation-unconfirmed"
    | "generation-interrupted"
    | "generation-aborted"
    | "stream-status";
  requestId?: string;
  conversationId?: string;
  generationRequestId?: string | null;
  marker?: NetworkMarker | null;
  status?: string;
  reason?: string;
}

declare global {
  interface Window {
    __CFPT_CHAT_STATE_BRIDGE__?: boolean;
  }
}

function emit(payload: Omit<ChatStatePayload, "version">): void {
  window.postMessage(
    { source: BRIDGE_SOURCE, payload: { version: EVENT_VERSION, ...payload } },
    "*",
  );
}

function nextRequestId(): string {
  requestSeq += 1;
  return `${documentNonce}:${requestSeq}`;
}

function absoluteUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function pathname(input: RequestInfo | URL): string {
  try {
    return new URL(absoluteUrl(input), location.href).pathname;
  } catch {
    return "";
  }
}

function method(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  return input instanceof Request ? input.method.toUpperCase() : "GET";
}

type RequestScope = Pick<ChatStatePayload, "requestId" | "conversationId" | "generationRequestId">;

async function inspectConversationResponse(response: Response, scope: RequestScope): Promise<void> {
  try {
    const raw = await response.text();
    if (!response.ok) {
      emit({ event: "generation-aborted", ...scope, reason: `HTTP ${response.status}` });
      return;
    }
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      if (!hasTerminalSseFrame(raw)) {
        emit({ event: "generation-unconfirmed", ...scope, reason: "missing-terminal-frame" });
        return;
      }
    }
    emit({ event: "generation-complete", ...scope, marker: extractNetworkMarker(raw) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    emit({
      event: "generation-aborted",
      ...scope,
      reason: name || "response-read-failed",
    });
  }
}

async function inspectStreamStatus(response: Response, scope: RequestScope): Promise<void> {
  try {
    const body = (await response.json()) as { status?: unknown };
    if (typeof body.status === "string") {
      emit({ event: "stream-status", ...scope, status: body.status.toUpperCase() });
    }
  } catch {
    // Status polling is only a fallback signal.
  }
}

function generationForStatus(
  generation: RequestScope | undefined,
  poll: RequestScope,
): string | null {
  if (!generation) return null;
  if (generation.conversationId && generation.conversationId !== poll.conversationId) return null;
  return generation.requestId ?? null;
}

function install(): void {
  if (installed) return;
  installed = true;
  const nativeFetch = window.fetch.bind(window);
  let latestGeneration: RequestScope | undefined;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = pathname(input);
    const verb = method(input, init);
    const requestId = nextRequestId();
    const isConversation = verb === "POST" && path === "/backend-api/f/conversation";
    const isStop = verb === "POST" && path === "/backend-api/stop_conversation";
    const statusConversation = /\/backend-api\/conversation\/([^/]+)\/stream_status$/.exec(path);
    const isStreamStatus = verb === "GET" && Boolean(statusConversation);
    const conversationId = statusConversation?.[1] ?? conversationIdFromUrl(location.href);
    const scope: RequestScope = { requestId, ...(conversationId ? { conversationId } : {}) };

    if (isConversation) {
      latestGeneration = scope;
      emit({ event: "generation-start", ...scope });
    }
    if (isStreamStatus) scope.generationRequestId = generationForStatus(latestGeneration, scope);
    if (isStop) emit({ event: "generation-interrupted", ...scope, reason: "stop_conversation" });

    try {
      const response = await nativeFetch(input, init);
      if (isConversation) void inspectConversationResponse(response.clone(), scope);
      if (isStreamStatus) void inspectStreamStatus(response.clone(), scope);
      return response;
    } catch (error) {
      if (isConversation) {
        const name = error instanceof Error ? error.name : "fetch-failed";
        emit({ event: "generation-aborted", ...scope, reason: name });
      }
      throw error;
    }
  };
}

if (!window.__CFPT_CHAT_STATE_BRIDGE__) {
  window.__CFPT_CHAT_STATE_BRIDGE__ = true;
  install();
}
