import { formatMarker, parseMarker } from "../common/marker";
import type { Marker } from "../common/types";

export type NetworkMarker = Marker & { text: string };

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out);
}

function protocolCandidateText(raw: string): string {
  const pieces: string[] = [raw, raw.replace(/\\n/g, "\n").replace(/\\"/g, '"')];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const body = trimmed.slice(5).trim();
    if (!body || body === "[DONE]") continue;
    try {
      const parsed = JSON.parse(body) as unknown;
      const strings: string[] = [];
      collectStrings(parsed, strings);
      if (strings.length > 0) pieces.push(strings.join(""));
    } catch {
      // Streams can contain non-JSON control lines; raw text is still checked below.
    }
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const strings: string[] = [];
    collectStrings(parsed, strings);
    if (strings.length > 0) pieces.push(strings.join(""));
  } catch {
    // Most conversation responses are streamed rather than one JSON document.
  }
  return pieces.join("\n");
}

/** Decode the existing network candidates with the same grammar as native transcript markers. */
export function extractNetworkMarker(raw: string): NetworkMarker | null {
  const marker = parseMarker(protocolCandidateText(raw));
  return marker ? { ...marker, text: formatMarker(marker) } : null;
}
