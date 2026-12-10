import { extractNetworkMarker, type NetworkMarker } from "./network-marker";

const BRIDGE_SOURCE = "cfpt-chat-state-bridge";
const EVENT_VERSION = 1;

let installed = false;
let requestSeq = 0;

interface ChatStatePayload {
  version: number;
  event:
    | "generation-start"
    | "generation-complete"
    | "generation-interrupted"
    | "generation-aborted"
    | "stream-status";
  requestId?: string;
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
  return `turn-${requestSeq}`;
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

async function inspectConversationResponse(response: Response, requestId: string): Promise<void> {
  try {
    const raw = await response.text();
    emit({ event: "generation-complete", requestId, marker: extractNetworkMarker(raw) });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    emit({
      event: "generation-aborted",
      requestId,
      reason: name || "response-read-failed",
    });
  }
}

async function inspectStreamStatus(response: Response, requestId: string): Promise<void> {
  try {
    const body = (await response.json()) as { status?: unknown };
    if (typeof body.status === "string") {
      emit({ event: "stream-status", requestId, status: body.status.toUpperCase() });
    }
  } catch {
    // Status polling is only a fallback signal.
  }
}

function install(): void {
  if (installed) return;
  installed = true;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = pathname(input);
    const verb = method(input, init);
    const requestId = nextRequestId();
    const isConversation = verb === "POST" && path === "/backend-api/f/conversation";
    const isStop = verb === "POST" && path === "/backend-api/stop_conversation";
    const isStreamStatus =
      verb === "GET" && /\/backend-api\/conversation\/[^/]+\/stream_status$/.test(path);

    if (isConversation) emit({ event: "generation-start", requestId });
    if (isStop) emit({ event: "generation-interrupted", requestId, reason: "stop_conversation" });

    try {
      const response = await nativeFetch(input, init);
      if (isConversation) void inspectConversationResponse(response.clone(), requestId);
      if (isStreamStatus) void inspectStreamStatus(response.clone(), requestId);
      return response;
    } catch (error) {
      if (isConversation) {
        const name = error instanceof Error ? error.name : "fetch-failed";
        emit({ event: "generation-aborted", requestId, reason: name });
      }
      throw error;
    }
  };
}

if (!window.__CFPT_CHAT_STATE_BRIDGE__) {
  window.__CFPT_CHAT_STATE_BRIDGE__ = true;
  install();
}

