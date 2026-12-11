import { beforeEach, describe, expect, it } from "vitest";
import { installChromeMock } from "./chrome-mock";

installChromeMock();
const storage = await import("../src/common/storage");
const { newRunState } = await import("../src/common/state-machine");
const { DEFAULT_SETTINGS } = await import("../src/common/types");

let stores: ReturnType<typeof installChromeMock>;

beforeEach(() => {
  stores = installChromeMock();
});

describe("settings", () => {
  it("returns defaults when nothing is stored", async () => {
    expect(await storage.loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it.each([
    {
      name: "malformed values",
      stored: {
        v: 99,
        continueMessage: "   ",
        autoContinueCap: -10,
        sendDelayMs: Number.POSITIVE_INFINITY,
        quietMs: "3000",
        toolQuietMs: 999_999,
        maxStreamMinutes: 0,
        contractRefreshEvery: 1_000,
        notificationsEnabled: "yes",
        templateRepo: null,
        unknownFutureField: "ignored",
      },
      expected: {
        ...DEFAULT_SETTINGS,
        autoContinueCap: 1,
        toolQuietMs: 120_000,
        maxStreamMinutes: 1,
        contractRefreshEvery: 100,
      },
    },
    {
      name: "partial legacy values",
      stored: {
        v: 0,
        continueMessage: "  keep going  ",
        autoContinueCap: 7,
        notificationsEnabled: false,
        obsoleteSetting: true,
      },
      expected: {
        ...DEFAULT_SETTINGS,
        continueMessage: "keep going",
        autoContinueCap: 7,
        notificationsEnabled: false,
      },
    },
    {
      name: "valid values",
      stored: {
        v: 1,
        continueMessage: "  next  ",
        autoContinueCap: 500,
        sendDelayMs: 2_000,
        quietMs: 60_000,
        toolQuietMs: 120_000,
        maxStreamMinutes: 180,
        contractRefreshEvery: 100,
        notificationsEnabled: false,
        templateRepo: "  owner/template  ",
      },
      expected: {
        v: 1,
        continueMessage: "next",
        autoContinueCap: 500,
        sendDelayMs: 2_000,
        quietMs: 60_000,
        toolQuietMs: 120_000,
        maxStreamMinutes: 180,
        contractRefreshEvery: 100,
        notificationsEnabled: false,
        templateRepo: "owner/template",
      },
    },
  ])("normalizes $name loaded from sync storage", async ({ stored, expected }) => {
    stores.sync["cfpt:settings"] = stored;
    expect(await storage.loadSettings()).toEqual(expected);
  });

  it("normalizes settings before writing sync storage", async () => {
    await storage.saveSettings({
      ...DEFAULT_SETTINGS,
      autoContinueCap: 999,
      sendDelayMs: 1,
      templateRepo: "  owner/template  ",
    });

    expect(stores.sync["cfpt:settings"]).toEqual({
      ...DEFAULT_SETTINGS,
      autoContinueCap: 500,
      sendDelayMs: 2_000,
      templateRepo: "owner/template",
    });
  });
});

describe("run state", () => {
  it("round-trips", async () => {
    const state = newRunState("c1", 123);
    await storage.saveRun(state);
    expect(await storage.loadRun("c1")).toEqual(state);
  });

  it("persists the Ultra Code queue and checkpoint fields", async () => {
    const state = {
      ...newRunState("ultra", 123),
      repo: "owner/project",
      repoName: "owner/project",
      repoMode: "existing" as const,
      idea: "persist my draft",
      lastUserText: "last human instruction",
      queuedUserTexts: ["first", "second"],
      lastLifecycleSignal: "generation-complete",
      lastMarker: {
        status: "CONTINUE" as const,
        version: 1,
        raw: "CONTINUE",
        item: "2/6 — build",
        url: "https://github.com/owner/project/pull/7",
      },
    };

    await storage.saveRun(state);
    expect(await storage.loadRun("ultra")).toEqual(state);
  });

  it("normalizes and restores complete repository state for one conversation", async () => {
    const draft = {
      ...newRunState("repo-conversation", 123),
      repoName: "https://github.com/Owner/project.git",
      repoMode: "new" as const,
      idea: "keep this idea",
    };

    await storage.saveRun(draft);
    const restoredDraft = await storage.loadRun("repo-conversation");
    expect(restoredDraft?.repoName).toBe("Owner/project");
    expect(restoredDraft?.repoMode).toBe("existing");
    expect(restoredDraft?.idea).toBe("keep this idea");
    expect(restoredDraft?.repo).toBeUndefined();

    const locked = {
      ...draft,
      repo: "Owner/project",
      repoName: "stale/value",
      repoMode: "new" as const,
    };
    await storage.saveRun(locked);
    const restoredLocked = await storage.loadRun("repo-conversation");
    expect(restoredLocked?.repo).toBe("Owner/project");
    expect(restoredLocked?.repoName).toBe("Owner/project");
    expect(restoredLocked?.repoMode).toBe("existing");
  });

  it("keeps simultaneous conversation state independent", async () => {
    const first = {
      ...newRunState("conversation-a", 1),
      repo: "owner/first",
      repoName: "owner/first",
      repoMode: "existing" as const,
      idea: "first project",
      autoContinueEnabled: false,
    };
    const second = {
      ...newRunState("conversation-b", 2),
      repo: "owner/second",
      repoName: "owner/second",
      repoMode: "existing" as const,
      idea: "second project",
      queuedUserText: "second follow-up",
    };

    await storage.saveRun(first);
    await storage.saveRun(second);

    const restoredFirst = await storage.loadRun("conversation-a");
    const restoredSecond = await storage.loadRun("conversation-b");
    expect(restoredFirst).toEqual({ ...first, autoContinueEnabled: true });
    expect(restoredSecond).toEqual(second);
    expect(restoredFirst?.repo).toBe("owner/first");
    expect((await storage.loadRun("conversation-b"))?.repo).toBe("owner/second");
    expect(stores.local[storage.runKey("conversation-a")]).not.toEqual(
      stores.local[storage.runKey("conversation-b")],
    );
  });

  it("returns null for unknown conversations", async () => {
    expect(await storage.loadRun("nope")).toBeNull();
  });

  it("migrates pending keys and the repository lock to the real conversation id", async () => {
    const state = {
      ...newRunState("pending:abc", 1),
      repo: "owner/project",
      repoMode: "existing" as const,
      repoName: "owner/project",
    };
    await storage.saveRun(state);
    const migrated = await storage.migrateRunKey(state, "real-id");
    expect(migrated.conversationId).toBe("real-id");
    expect(migrated.repo).toBe("owner/project");
    expect(await storage.loadRun("real-id")).toEqual(migrated);
    expect(await storage.loadRun("pending:abc")).toBeNull();
  });

  it("deletes runs", async () => {
    const state = newRunState("c2", 1);
    await storage.saveRun(state);
    await storage.deleteRun("c2");
    expect(await storage.loadRun("c2")).toBeNull();
  });
});

describe("tab lock", () => {
  it("grants exactly one of two simultaneous acquisitions", async () => {
    const results = await Promise.all([
      storage.acquireTabLock("c1", "tab-a"),
      storage.acquireTabLock("c1", "tab-b"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? "tab-a" : "tab-b";
    expect(await storage.heartbeatTabLock("c1", winner)).toBe(true);
  });

  it("rejects an old heartbeat and release racing with stale lock takeover", async () => {
    await storage.acquireTabLock("c1", "tab-a");
    stores.local["cfpt:lock:c1"] = { nonce: "tab-a", at: Date.now() - 60_000 };
    const [acquired, heartbeat] = await Promise.all([
      storage.acquireTabLock("c1", "tab-b"),
      storage.heartbeatTabLock("c1", "tab-a"),
      storage.releaseTabLock("c1", "tab-a"),
    ]);
    expect(acquired).toBe(true);
    expect(heartbeat).toBe(false);
    expect(await storage.heartbeatTabLock("c1", "tab-b")).toBe(true);
  });

  it("grants the lock to the first tab and refuses a live second tab", async () => {
    expect(await storage.acquireTabLock("c1", "tab-a")).toBe(true);
    expect(await storage.acquireTabLock("c1", "tab-b")).toBe(false);
  });

  it("allows different tabs to drive different conversations simultaneously", async () => {
    expect(await storage.acquireTabLock("conversation-a", "tab-a")).toBe(true);
    expect(await storage.acquireTabLock("conversation-b", "tab-b")).toBe(true);
    expect(await storage.heartbeatTabLock("conversation-a", "tab-a")).toBe(true);
    expect(await storage.heartbeatTabLock("conversation-b", "tab-b")).toBe(true);
  });

  it("is reentrant for the same nonce", async () => {
    expect(await storage.acquireTabLock("c1", "tab-a")).toBe(true);
    expect(await storage.acquireTabLock("c1", "tab-a")).toBe(true);
  });

  it("steals a stale lock", async () => {
    await storage.acquireTabLock("c1", "tab-a");
    const key = "cfpt:lock:c1";
    const lock = stores.local[key] as { nonce: string; at: number };
    stores.local[key] = { ...lock, at: Date.now() - 60_000 };
    expect(await storage.acquireTabLock("c1", "tab-b")).toBe(true);
  });

  it("heartbeats only a lock owned by the same tab", async () => {
    await storage.acquireTabLock("c1", "tab-a");
    expect(await storage.heartbeatTabLock("c1", "tab-a")).toBe(true);
    expect(await storage.heartbeatTabLock("c1", "tab-b")).toBe(false);
  });

  it("does not let a suspended old owner overwrite a newer owner", async () => {
    await storage.acquireTabLock("c1", "tab-a");
    const key = "cfpt:lock:c1";
    const lock = stores.local[key] as { nonce: string; at: number };
    stores.local[key] = { ...lock, at: Date.now() - 60_000 };

    expect(await storage.acquireTabLock("c1", "tab-b")).toBe(true);
    expect(await storage.heartbeatTabLock("c1", "tab-a")).toBe(false);
    expect(await storage.acquireTabLock("c1", "tab-c")).toBe(false);
  });

  it("release only removes its own lock", async () => {
    await storage.acquireTabLock("c1", "tab-a");
    await storage.releaseTabLock("c1", "tab-b");
    expect(await storage.acquireTabLock("c1", "tab-c")).toBe(false);
    await storage.releaseTabLock("c1", "tab-a");
    expect(await storage.acquireTabLock("c1", "tab-c")).toBe(true);
  });
});

describe("owned snapshots", () => {
  it("rejects stale writes after takeover and preserves the new owner's state", async () => {
    const initial = newRunState("c1", 1);
    await storage.acquireTabLock("c1", "tab-a");
    expect(await storage.saveOwnedRun(initial, "tab-a")).toBe(true);
    stores.local["cfpt:lock:c1"] = { nonce: "tab-a", at: Date.now() - 60_000 };
    await storage.acquireTabLock("c1", "tab-b");
    const latest = { ...initial, idea: "new owner" };
    expect(await storage.saveOwnedRun(latest, "tab-b")).toBe(true);
    expect(await storage.saveOwnedRun(initial, "tab-a")).toBe(false);
    expect(await storage.loadRun("c1")).toEqual(latest);
  });
});

describe("conversation ownership", () => {
  it("moves the run, repository lock, and driver lock to the permanent id", async () => {
    const state = { ...newRunState("pending:abc", 1), repo: "owner/project" };
    await storage.saveRun(state);
    await storage.acquireTabLock("pending:abc", "tab-a");

    const migrated = await storage.adoptConversationOwnership(state, "real-id", "tab-a");

    expect(migrated?.conversationId).toBe("real-id");
    expect(migrated?.repo).toBe("owner/project");
    expect(await storage.loadRun("pending:abc")).toBeNull();
    expect(await storage.loadRun("real-id")).toEqual(migrated);
    expect(await storage.acquireTabLock("pending:abc", "tab-b")).toBe(true);
    expect(await storage.acquireTabLock("real-id", "tab-b")).toBe(false);
  });

  it("rejects late source writes after adoption without recreating the pending run", async () => {
    const state = newRunState("pending:abc", 1);
    await storage.acquireTabLock("pending:abc", "tab-a");
    await storage.saveOwnedRun(state, "tab-a");
    const migrated = await storage.adoptConversationOwnership(state, "real-id", "tab-a");
    expect(migrated).not.toBeNull();
    expect(await storage.saveOwnedRun(state, "tab-a")).toBe(false);
    expect(await storage.loadRun("pending:abc")).toBeNull();
    expect(await storage.loadRun("real-id")).toEqual(migrated);
  });

  it("rejects adoption by a former source owner", async () => {
    const state = newRunState("pending:abc", 1);
    await storage.acquireTabLock("pending:abc", "tab-a");
    await storage.saveOwnedRun(state, "tab-a");
    stores.local["cfpt:lock:pending:abc"] = { nonce: "tab-a", at: Date.now() - 60_000 };
    await storage.acquireTabLock("pending:abc", "tab-b");
    expect(await storage.adoptConversationOwnership(state, "real-id", "tab-a")).toBeNull();
    expect(await storage.loadRun("pending:abc")).toEqual(state);
    expect(await storage.loadRun("real-id")).toBeNull();
  });

  it("preserves an existing destination checkpoint even without a live lock", async () => {
    const state = newRunState("pending:abc", 1);
    const existing = { ...newRunState("real-id", 2), idea: "existing" };
    await storage.acquireTabLock("pending:abc", "tab-a");
    await storage.saveOwnedRun(state, "tab-a");
    await storage.saveRun(existing);
    expect(await storage.adoptConversationOwnership(state, "real-id", "tab-a")).toBeNull();
    expect(await storage.loadRun("real-id")).toEqual(existing);
    expect(await storage.loadRun("pending:abc")).toEqual(state);
  });

  it("does not migrate when another tab owns the permanent id", async () => {
    const state = newRunState("pending:abc", 1);
    await storage.saveRun(state);
    await storage.acquireTabLock("pending:abc", "tab-a");
    await storage.acquireTabLock("real-id", "tab-b");

    const migrated = await storage.adoptConversationOwnership(state, "real-id", "tab-a");

    expect(migrated).toBeNull();
    expect(await storage.loadRun("pending:abc")).toEqual(state);
    expect(await storage.loadRun("real-id")).toBeNull();
    expect(await storage.acquireTabLock("pending:abc", "tab-c")).toBe(false);
    expect(await storage.acquireTabLock("real-id", "tab-c")).toBe(false);
  });
});

describe("owned rollover checkpoints", () => {
  it("creates a successor without removing the source or locking out the new document", async () => {
    const source = newRunState("source", 1);
    const next = { ...source, conversationId: "pending:next", handoffPending: true };
    await storage.acquireTabLock("source", "tab-a");
    await storage.saveOwnedRun(source, "tab-a");
    expect(await storage.saveOwnedHandoff("source", next, "tab-a")).toBe(true);
    expect(await storage.loadRun("source")).toEqual(source);
    expect(await storage.loadRun("pending:next")).toEqual(next);
    expect(await storage.acquireTabLock("pending:next", "new-document")).toBe(true);
  });

  it("refuses a stale source owner and preserves existing successor data", async () => {
    const source = newRunState("source", 1);
    const next = { ...source, conversationId: "pending:next", handoffPending: true };
    await storage.acquireTabLock("source", "tab-a");
    stores.local["cfpt:lock:source"] = { nonce: "tab-a", at: Date.now() - 60_000 };
    await storage.acquireTabLock("source", "tab-b");
    expect(await storage.saveOwnedHandoff("source", next, "tab-a")).toBe(false);
    expect(await storage.loadRun("pending:next")).toBeNull();
    await storage.saveRun(next);
    const changed = { ...next, idea: "overwrite attempt" };
    expect(await storage.saveOwnedHandoff("source", changed, "tab-b")).toBe(false);
    expect(await storage.loadRun("pending:next")).toEqual(next);
  });
});
