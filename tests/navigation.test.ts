import { describe, expect, it } from "vitest";
import {
  freshConversationUrl,
  matchesRolloverScope,
  parseRolloverBinding,
  serializeNavigation,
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
    const preparing = { ...binding, stage: "preparing", sourceUpdatedAt: 1 };
    expect(parseRolloverBinding(JSON.stringify(preparing))).toEqual(preparing);
    expect(matchesRolloverScope({ ...binding, stage: "preparing" }, binding.scope)).toBe(false);
    expect(parseRolloverBinding(JSON.stringify({ ...binding, stage: "preparing" }))).toBeNull();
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

describe("serialized navigation", () => {
  it("never overlaps transitions and skips a superseded route", async () => {
    let href = "first";
    const visited: string[] = [];
    let finish!: () => void;
    const navigate = serializeNavigation(
      async (route) => {
        visited.push(route);
        if (route === "first") await new Promise<void>((resolve) => (finish = resolve));
      },
      () => href,
    );

    const first = navigate(href);
    await Promise.resolve();
    href = "second";
    const second = navigate(href);
    href = "third";
    const third = navigate(href);
    expect(visited).toEqual(["first"]);
    finish();
    await Promise.all([first, second, third]);
    expect(visited).toEqual(["first", "third"]);
  });

  it("orders lifecycle cleanup and restoration after in-flight navigation", async () => {
    const visited: string[] = [];
    let finish!: () => void;
    const navigate = serializeNavigation(
      async () => {
        visited.push("navigation started");
        await new Promise<void>((resolve) => (finish = resolve));
        visited.push("navigation finished");
      },
      () => "current",
    );
    const active = navigate("current");
    await Promise.resolve();
    const cleanup = navigate.enqueue(async () => {
      visited.push("checkpoint and release");
    });
    const restore = navigate.enqueue(async () => {
      visited.push("restore");
    });
    expect(visited).toEqual(["navigation started"]);
    finish();
    await Promise.all([active, cleanup, restore]);
    expect(visited).toEqual([
      "navigation started",
      "navigation finished",
      "checkpoint and release",
      "restore",
    ]);
  });

  it("continues processing routes after an earlier transition rejects", async () => {
    let href = "first";
    const navigate = serializeNavigation(
      async (route) => {
        if (route === "first") throw new Error("failed route");
      },
      () => href,
    );
    await expect(navigate(href)).rejects.toThrow("failed route");
    href = "second";
    await expect(navigate(href)).resolves.toBeUndefined();
  });
});
