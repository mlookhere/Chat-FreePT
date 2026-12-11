import { describe, expect, it } from "vitest";
import {
  freshConversationUrl,
  matchesRolloverScope,
  parseRolloverBinding,
} from "../src/content/navigation";

describe("fresh conversation navigation", () => {
  it.each([
    ["https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc", "https://chatgpt.com/"],
    [
      "https://chatgpt.com/g/g-p-example/c/12345678-1234-1234-1234-123456789abc",
      "https://chatgpt.com/g/g-p-example/project",
    ],
    [
      "https://chatgpt.com/g/g-p-example/project?foo=bar",
      "https://chatgpt.com/g/g-p-example/project",
    ],
    [
      "https://chatgpt.com/g/g-example/c/12345678-1234-1234-1234-123456789abc#old",
      "https://chatgpt.com/g/g-example",
    ],
  ])("preserves the conversation scope for %s", (href, expected) => {
    expect(freshConversationUrl(href)).toBe(expected);
  });
});

describe("pending rollover scope", () => {
  const binding = {
    pendingId: "pending:next",
    sourceId: "12345678-1234-1234-1234-123456789abc",
    scope: "https://chatgpt.com/g/g-p-example/project",
    repo: "owner/project",
  };

  it("round trips a scoped binding and rejects legacy or malformed pointers", () => {
    expect(parseRolloverBinding(JSON.stringify(binding))).toEqual(binding);
    expect(parseRolloverBinding("pending:next")).toBeNull();
    expect(parseRolloverBinding("{}")).toBeNull();
    expect(parseRolloverBinding("null")).toBeNull();
  });

  it.each([
    ["https://chatgpt.com/g/g-p-example/project", true],
    ["https://chatgpt.com/g/g-p-example/c/98765432-1234-1234-1234-123456789abc", true],
    ["https://chatgpt.com/g/g-p-example/c/12345678-1234-1234-1234-123456789abc", false],
    ["https://chatgpt.com/g/g-p-other/project", false],
    ["https://chatgpt.com/", false],
    ["https://chat.openai.com/g/g-p-example/project", false],
  ])("checks the destination scope for %s", (href, expected) => {
    expect(matchesRolloverScope(binding, href)).toBe(expected);
  });
});
