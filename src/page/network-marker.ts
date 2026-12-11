import { formatMarker, parseMarker } from "../common/marker";
import type { Marker } from "../common/types";

export type NetworkMarker = Marker & { text: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function decode(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function assistantText(message: Record<string, unknown>): string | undefined {
  if (record(message["author"])?.["role"] !== "assistant") return undefined;
  if (message["recipient"] !== undefined && message["recipient"] !== "all") return undefined;
  if (message["channel"] !== undefined && message["channel"] !== "final") return undefined;
  const content = record(message["content"]);
  const parts = content?.["parts"];
  if (content?.["content_type"] !== "text" || !Array.isArray(parts)) return undefined;
  return parts.every((part) => typeof part === "string") ? parts.join("") : undefined;
}

function responseRecords(raw: string): unknown[] {
  const value = decode(raw);
  if (value !== undefined) return [value];
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith("data:"))
    .map((line) => decode(line.trimStart().slice(5).trim()));
}

function candidateText(raw: string): string {
  let text = "";
  let assistant = false;
  for (const value of responseRecords(raw)) {
    const frame = record(value);
    if (!frame) continue;
    const message = record(frame["message"]) ?? record(record(frame["v"])?.["message"]);
    if (message) {
      const snapshot = assistantText(message);
      assistant = snapshot !== undefined;
      text = snapshot ?? "";
      continue;
    }
    // Retain the narrow legacy text-only envelope; never recursively inspect tool data.
    if (Object.keys(frame).length === 1 && typeof frame["text"] === "string") {
      text = frame["text"];
      assistant = false;
      continue;
    }
    if (
      assistant &&
      frame["p"] === "/message/content/parts/0" &&
      frame["o"] === "append" &&
      typeof frame["v"] === "string"
    ) {
      text += frame["v"];
    }
  }
  return text;
}

/** A closed SSE response is not a completed generation without its terminal frame. */
export function hasTerminalSseFrame(raw: string): boolean {
  return raw.trimEnd().split(/\r?\n/).at(-1)?.trim() === "data: [DONE]";
}

/** Parse recognized assistant text only; unknown wire formats defer to the transcript. */
export function extractNetworkMarker(raw: string): NetworkMarker | null {
  const marker = parseMarker(candidateText(raw));
  return marker ? { ...marker, text: formatMarker(marker) } : null;
}
