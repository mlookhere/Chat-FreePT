import { describe, expect, it } from "vitest";
import { freshConversationUrl } from "../src/content/navigation";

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
