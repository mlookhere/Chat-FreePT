import { describe, expect, it } from "vitest";
import type { Effect, MachineEvent } from "../src/common/state-machine";
import {
  isActive,
  newRunState,
  prepareConversationHandoff,
  reduce,
} from "../src/common/state-machine";
import type { Marker, RunState, Settings } from "../src/common/types";
import { DEFAULT_SETTINGS } from "../src/common/types";

const settings: Settings = { ...DEFAULT_SETTINGS, sendDelayMs: 1000, autoContinueCap: 3 };

function marker(status: Marker["status"], fields: Partial<Marker> = {}): Marker {
  return { status, version: 1, raw: status, ...fields };
}

function start(): RunState {
  const initial = newRunState("c1", 1000);
  return reduce(
    initial,
    { type: "USER_START", idea: "build a thing", repoMode: "existing", repoName: "o/r" },
    settings,
  ).state;
}

function drive(state: RunState, events: MachineEvent[]): { state: RunState; effects: Effect[] } {
  let current = state;
  const all: Effect[] = [];
  for (const event of events) {
    const result = reduce(current, event, settings);
    current = result.state;
    all.push(...result.effects);
  }
  return { state: current, effects: all };
}

function toStreaming(state: RunState): RunState {
  return drive(state, [{ type: "INSERT_OK" }, { type: "SEND_OK" }]).state;
}

describe("state persistence context", () => {
  it("persists idle repository and idea drafts before planning starts", () => {
    const initial = newRunState("c1", 1000);
    const result = reduce(
      initial,
      { type: "USER_UPDATE_DRAFT", repoName: "owner/draft", idea: "draft project" },
      settings,
    );
    expect(result.state.repoName).toBe("owner/draft");
    expect(result.state.repoMode).toBe("existing");
    expect(result.state.idea).toBe("draft project");
    expect(result.effects).toEqual([]);
  });

  it("tracks the latest human-authored message as queued messages are sent", () => {
    let state = start();
    expect(state.lastUserText).toBe("build a thing");
    state = reduce(
      state,
      { type: "USER_QUEUE_NEXT", text: "run the release checks" },
      settings,
    ).state;
    state = toStreaming(state);
    state = reduce(
      state,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    ).state;
    state = reduce(state, { type: "COOLDOWN_ELAPSED" }, settings).state;
    expect(state.lastUserText).toBe("run the release checks");
  });

  it("resumes when ChatGPT starts generating after an interruption", () => {
    const interrupted = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    const resumed = reduce(interrupted, { type: "STREAM_STARTED" }, settings);
    expect(resumed.state.status).toBe("streaming");
    expect(resumed.state.lastLifecycleSignal).toBe("generation-start");
    expect(resumed.state.pauseReason).toBeUndefined();
  });

  it("resumes an interrupted run through the queued continuation boundary", () => {
    let state = toStreaming(start());
    state = reduce(
      state,
      { type: "USER_QUEUE_NEXT", text: "make the transition seamless" },
      settings,
    ).state;
    state = reduce(
      state,
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;

    const resumed = reduce(state, { type: "USER_RESUME" }, settings);
    expect(resumed.state.status).toBe("cooldown");
    expect(resumed.effects).toContainEqual({ do: "startCooldown", ms: 1000 });

    const sent = reduce(resumed.state, { type: "COOLDOWN_ELAPSED" }, settings);
    expect(sent.state.status).toBe("inserting");
    expect(sent.state.lastUserText).toBe("make the transition seamless");
    expect(sent.state.queuedUserTexts).toBeUndefined();
    expect(sent.state.pendingQueuedUserText).toBe("make the transition seamless");
    expect(sent.effects).toContainEqual({
      do: "insertAndSend",
      kind: "queued_user_text",
      text: "make the transition seamless",
    });
  });

  it("resumes an interrupted run with normal auto-continue when the queue is empty", () => {
    const interrupted = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;

    const resumed = reduce(interrupted, { type: "USER_RESUME" }, settings);
    expect(resumed.state.status).toBe("cooldown");

    const sent = reduce(resumed.state, { type: "COOLDOWN_ELAPSED" }, settings);
    expect(sent.state.autoSends).toBe(1);
    expect(sent.effects).toContainEqual({ do: "insertAndSend", kind: "continue" });
  });

  it("repairs a persisted phantom stream from an interrupted resume", () => {
    let stale = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    stale = { ...stale, status: "streaming" };

    const recovered = reduce(stale, { type: "RECOVERY_CONTINUE" }, settings);
    expect(recovered.state.status).toBe("cooldown");
    expect(recovered.effects).toContainEqual({ do: "startCooldown", ms: 1000 });
  });
});

describe("state machine permission boundary", () => {
  it("requires manual approval and preserves deliberate pauses", () => {
    const interrupted = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    const waiting = reduce(interrupted, { type: "PERMISSION_REQUIRED" }, settings);
    expect(waiting.state.status).toBe("paused");
    expect(waiting.state.lastLifecycleSignal).toBe("permission-required");
    expect(waiting.effects.some((effect) => effect.do === "insertAndSend")).toBe(false);
    const recovery = reduce(waiting.state, { type: "RECOVERY_CONTINUE" }, settings);
    expect(recovery.state).toBe(waiting.state);
    const resumed = reduce(waiting.state, { type: "STREAM_STARTED" }, settings);
    expect(resumed.state.status).toBe("streaming");

    const manuallyPaused = reduce(toStreaming(start()), { type: "USER_PAUSE" }, settings).state;
    const ignored = reduce(manuallyPaused, { type: "PERMISSION_REQUIRED" }, settings);
    expect(ignored.state).toBe(manuallyPaused);
  });
});

describe("state machine continuation lifecycle", () => {
  it("USER_START enters planning and requests the plan prompt", () => {
    const initial = newRunState("c1", 1000);
    const { state, effects } = reduce(
      initial,
      { type: "USER_START", idea: "an idea", repoMode: "existing", repoName: "o/r" },
      settings,
    );
    expect(state.phase).toBe("planning");
    expect(state.status).toBe("inserting");
    expect(effects).toContainEqual({ do: "insertAndSend", kind: "plan" });
  });

  it("requires a repository before planning", () => {
    const result = reduce(
      newRunState("c1", 1000),
      { type: "USER_START", idea: "an idea", repoMode: "new", repoName: "" },
      settings,
    );
    expect(result.state.status).toBe("error");
    expect(result.state.errorCode).toBe("repo-required");
  });

  it("locks the normalized repository and refuses a later switch", () => {
    let state = reduce(
      newRunState("c1", 1000),
      {
        type: "USER_START",
        idea: "an idea",
        repoMode: "existing",
        repoName: "https://github.com/Owner/project.git",
      },
      settings,
    ).state;
    expect(state.repo).toBe("Owner/project");

    state = reduce(toStreaming(state), { type: "USER_STOP" }, settings).state;
    expect(state.repo).toBe("Owner/project");

    const switched = reduce(
      state,
      { type: "USER_START", idea: "other", repoMode: "existing", repoName: "owner/other" },
      settings,
    );
    expect(switched.state.status).toBe("error");
    expect(switched.state.errorCode).toBe("repo-mismatch");
    expect(switched.state.repo).toBe("Owner/project");
  });

  it("rejects a status marker that reports a different repository", () => {
    const result = reduce(
      toStreaming(start()),
      {
        type: "REPLY_COMPLETE",
        marker: marker("CONTINUE", { repo: "other/repo" }),
        text: "",
      },
      settings,
    );
    expect(result.state.status).toBe("error");
    expect(result.state.errorCode).toBe("repo-mismatch");
    expect(result.state.repo).toBe("o/r");
  });
});

describe("state machine continuation lifecycle", () => {
  it("walks insert → send → streaming", () => {
    const state = toStreaming(start());
    expect(state.status).toBe("streaming");
    expect(isActive(state)).toBe(true);
  });

  it("CONTINUE marker schedules a cooldown", () => {
    const streaming = toStreaming(start());
    const { state, effects } = reduce(
      streaming,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "…" },
      settings,
    );
    expect(state.status).toBe("cooldown");
    expect(effects).toContainEqual({ do: "startCooldown", ms: 1000 });
  });

  it("cooldown elapse auto-continues and counts", () => {
    const streaming = toStreaming(start());
    const cooled = reduce(
      streaming,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    ).state;
    const { state, effects } = reduce(cooled, { type: "COOLDOWN_ELAPSED" }, settings);
    expect(state.status).toBe("inserting");
    expect(state.autoSends).toBe(1);
    expect(effects).toContainEqual({ do: "insertAndSend", kind: "continue" });
  });

  it("keeps continuing beyond the legacy auto-continue cap", () => {
    let state = { ...toStreaming(start()), autoSends: settings.autoContinueCap + 10 };
    state = reduce(
      state,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    ).state;
    const result = reduce(state, { type: "COOLDOWN_ELAPSED" }, settings);

    expect(result.state.status).toBe("inserting");
    expect(result.state.autoSends).toBe(settings.autoContinueCap + 11);
    expect(result.state.errorCode).toBeUndefined();
    expect(result.effects).toContainEqual({ do: "insertAndSend", kind: "continue" });
  });

  it("refreshes the contract every N auto-continues", () => {
    const refreshSettings = { ...settings, contractRefreshEvery: 2 };
    let state = start();
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) {
      state = toStreaming(state);
      state = reduce(
        state,
        { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
        refreshSettings,
      ).state;
      const result = reduce(state, { type: "COOLDOWN_ELAPSED" }, refreshSettings);
      state = result.state;
      for (const effect of result.effects) {
        if (effect.do === "insertAndSend") kinds.push(effect.kind);
      }
    }
    expect(kinds).toContain("contract_refresh");
  });
});

describe("state machine reply checkpoints", () => {
  it("persists the assistant baseline when a reply is armed", () => {
    const sending = drive(start(), [{ type: "INSERT_OK" }]).state;
    const result = reduce(
      sending,
      { type: "REPLY_EXPECTED", baselineAssistantKey: "message:before-send" },
      settings,
    );
    expect(result.state.replyBaselineAssistantKey).toBe("message:before-send");
  });

  it("rejects a stale reply that matches the pre-send assistant baseline", () => {
    let state = toStreaming(start());
    state = {
      ...state,
      replyBaselineAssistantKey: "message:before-send",
    };
    const result = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: marker("CONTINUE"),
        text: "",
        assistantKey: "message:before-send",
      },
      settings,
    );
    expect(result.state).toBe(state);
    expect(result.effects).toEqual([]);
  });

  it("consumes a fresh assistant turn only once", () => {
    let state = toStreaming(start());
    state = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: marker("CONTINUE"),
        text: "",
        assistantKey: "message:fresh",
      },
      settings,
    ).state;
    expect(state.lastProcessedAssistantKey).toBe("message:fresh");
    expect(state.status).toBe("cooldown");

    state = { ...state, status: "streaming" };
    const duplicate = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: marker("CONTINUE"),
        text: "",
        assistantKey: "message:fresh",
      },
      settings,
    );
    expect(duplicate.state).toBe(state);
    expect(duplicate.effects).toEqual([]);
  });

  it("accepts a fresh marker-bearing reply after the user answered directly in chat", () => {
    let state = toStreaming(start());
    state = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: marker("NEEDS_INPUT"),
        text: "",
        assistantKey: "message:question",
      },
      settings,
    ).state;
    expect(state.status).toBe("awaiting_user");

    const result = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: marker("CONTINUE"),
        text: "",
        assistantKey: "message:manual-answer-reply",
      },
      settings,
    );
    expect(result.state.status).toBe("cooldown");
    expect(result.state.lastProcessedAssistantKey).toBe("message:manual-answer-reply");
  });
});

describe("state machine marker transitions", () => {
  it("NEEDS_INPUT pauses for the user and notifies", () => {
    const streaming = toStreaming(start());
    const { state, effects } = reduce(
      streaming,
      { type: "REPLY_COMPLETE", marker: marker("NEEDS_INPUT", { note: "pick a name" }), text: "" },
      settings,
    );
    expect(state.status).toBe("awaiting_user");
    expect(state.pauseReason).toBe("pick a name");
    expect(effects.some((e) => e.do === "notify")).toBe(true);
  });

  it("PLAN_READY starts development automatically", () => {
    const streaming = toStreaming(start());
    const { state, effects } = reduce(
      streaming,
      {
        type: "REPLY_COMPLETE",
        marker: marker("PLAN_READY", { repo: "o/r", note: "5 items" }),
        text: "the plan",
      },
      settings,
    );
    expect(state.phase).toBe("developing");
    expect(state.status).toBe("inserting");
    expect(state.repo).toBe("o/r");
    expect(state.planSummary).toBe("5 items");
    expect(effects).toContainEqual({ do: "insertAndSend", kind: "develop" });
  });

  it("still starts development from a legacy persisted plan-ready state", () => {
    const legacy: RunState = {
      ...newRunState("c1", 1),
      repo: "o/r",
      repoName: "o/r",
      repoMode: "existing",
      phase: "plan_ready",
      status: "awaiting_user",
      autoSends: 9,
    };
    const result = reduce(legacy, { type: "USER_START_DEVELOPMENT" }, settings);
    expect(result.state.phase).toBe("developing");
    expect(result.state.status).toBe("inserting");
    expect(result.state.autoSends).toBe(0);
    expect(result.effects).toContainEqual({ do: "insertAndSend", kind: "develop" });
  });

  it("TESTING waits for human validation and a reply resumes development", () => {
    const developing = { ...toStreaming(start()), phase: "developing" as const };
    const waiting = reduce(
      developing,
      {
        type: "REPLY_COMPLETE",
        marker: marker("TESTING", { note: "Verify the extension in Chrome." }),
        text: "",
      },
      settings,
    );
    expect(waiting.state.phase).toBe("testing");
    expect(waiting.state.status).toBe("awaiting_user");
    expect(waiting.state.pauseReason).toBe("Verify the extension in Chrome.");
    expect(waiting.effects.some((effect) => effect.do === "notify")).toBe(true);

    const resumed = reduce(
      waiting.state,
      { type: "USER_REPLY", text: "Chrome test passed." },
      settings,
    );
    expect(resumed.state.phase).toBe("developing");
    expect(resumed.state.status).toBe("inserting");
    expect(resumed.effects).toContainEqual({
      do: "insertAndSend",
      kind: "user_text",
      text: "Chrome test passed.",
    });
  });

  it("COMPLETE stops the continuous project only after development", () => {
    let state = reduce(
      toStreaming(start()),
      { type: "REPLY_COMPLETE", marker: marker("PLAN_READY"), text: "" },
      settings,
    ).state;
    state = drive(state, [{ type: "INSERT_OK" }, { type: "SEND_OK" }]).state;
    const { state: done, effects } = reduce(
      state,
      { type: "REPLY_COMPLETE", marker: marker("COMPLETE", { repo: "o/r" }), text: "" },
      settings,
    );
    expect(done.phase).toBe("complete");
    expect(done.status).toBe("complete");
    expect(effects.some((e) => e.do === "showCompletion")).toBe(true);
  });
});

describe("state machine recovery and user control", () => {
  it("missing marker nudges once, then pauses", () => {
    let state = toStreaming(start());
    const first = reduce(
      state,
      { type: "REPLY_COMPLETE", marker: null, text: "no marker" },
      settings,
    );
    state = first.state;
    expect(state.nudges).toBe(1);
    expect(first.effects).toContainEqual({ do: "insertAndSend", kind: "nudge" });

    state = toStreaming(state);
    const second = reduce(state, { type: "REPLY_COMPLETE", marker: null, text: "" }, settings);
    expect(second.state.status).toBe("error");
    expect(second.state.errorCode).toBe("marker-missing");
  });

  it("allows explicit recovery from missing status without pretending a reply is streaming", () => {
    const failed = {
      ...toStreaming(start()),
      status: "error" as const,
      errorCode: "marker-missing" as const,
      nudges: 1,
    };
    const resumed = reduce(failed, { type: "USER_RESUME", resumeMode: "recover" }, settings);
    expect(resumed.state.status).toBe("inserting");
    expect(resumed.state.repo).toBe("o/r");
    expect(resumed.state.errorCode).toBeUndefined();
    expect(resumed.effects).toContainEqual({ do: "insertAndSend", kind: "nudge" });
    expect(resumed.effects.some((effect) => effect.do === "reconcile")).toBe(false);
  });

  it("a successful marker resets the nudge counter", () => {
    let state = toStreaming(start());
    state = reduce(state, { type: "REPLY_COMPLETE", marker: null, text: "" }, settings).state;
    state = toStreaming(state);
    state = reduce(
      state,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    ).state;
    expect(state.nudges).toBe(0);
  });

  it("pause blocks stream events; resume reconciles", () => {
    let state = toStreaming(start());
    state = reduce(state, { type: "USER_PAUSE" }, settings).state;
    expect(state.status).toBe("paused");
    const ignored = reduce(state, { type: "STREAM_STARTED" }, settings);
    expect(ignored.state).toBe(state);

    const resumed = reduce(state, { type: "USER_RESUME" }, settings);
    expect(resumed.state.status).toBe("streaming");
    expect(resumed.effects).toContainEqual({ do: "reconcile" });
  });

  it("STREAM_INTERRUPTED pauses without scheduling continuation", () => {
    const result = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    );
    expect(result.state.status).toBe("paused");
    expect(result.state.pauseReason).toBe("Generation stopped in ChatGPT");
    expect(result.effects).toContainEqual({ do: "badge", text: "II" });
    expect(result.effects.some((effect) => effect.do === "startCooldown")).toBe(false);
  });

  it("USER_STOP resets the run but preserves the repository lock", () => {
    const state = reduce(toStreaming(start()), { type: "USER_STOP" }, settings).state;
    expect(state.phase).toBe("idle");
    expect(state.status).toBe("idle");
    expect(state.repo).toBe("o/r");
    expect(state.repoName).toBe("o/r");
  });
});

describe("state machine external signals and handoff", () => {
  it("external blocking page signals pause with the right code", () => {
    const cases = [
      ["rate-limit", "rate-limited"],
      ["logged-out", "logged-out"],
      ["network-error", "network-error"],
    ] as const;
    for (const [signal, code] of cases) {
      const state = toStreaming(start());
      const result = reduce(state, { type: "PAGE_SIGNAL", signal }, settings);
      expect(result.state.status).toBe("error");
      expect(result.state.errorCode).toBe(code);
    }
  });

  it("conversation-full requests automatic handoff instead of human intervention", () => {
    const state = toStreaming(start());
    const result = reduce(state, { type: "PAGE_SIGNAL", signal: "conversation-full" }, settings);
    expect(result.state.status).toBe("paused");
    expect(result.state.errorCode).toBeUndefined();
    expect(result.state.pauseReason).toContain("continuing automatically");
    expect(result.effects).toContainEqual({ do: "handoffConversation" });
  });

  it("hands off an interrupted full conversation without replaying after reload", () => {
    const interrupted = reduce(
      toStreaming(start()),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    const first = reduce(
      interrupted,
      { type: "PAGE_SIGNAL", signal: "conversation-full" },
      settings,
    );
    expect(first.state.status).toBe("paused");
    expect(first.state.handoffStarted).toBe(true);
    expect(first.effects).toContainEqual({ do: "handoffConversation" });

    const duplicate = reduce(
      first.state,
      { type: "PAGE_SIGNAL", signal: "conversation-full" },
      settings,
    );
    expect(duplicate.state).toBe(first.state);
    expect(duplicate.effects).toEqual([]);

    const carried = prepareConversationHandoff(first.state, "pending:next", 5000);
    expect(carried.handoffStarted).toBeUndefined();
    expect(carried.handoffPending).toBe(true);
  });

  it("does not automatically hand off an intentionally paused chat", () => {
    const paused = reduce(toStreaming(start()), { type: "USER_PAUSE" }, settings).state;
    const result = reduce(paused, { type: "PAGE_SIGNAL", signal: "conversation-full" }, settings);
    expect(result.state).toBe(paused);
    expect(result.effects).toEqual([]);
  });

  it("prepares and starts a max-length handoff with the same project context", () => {
    const source: RunState = {
      ...toStreaming(start()),
      phase: "developing",
      repo: "o/r",
      repoName: "o/r",
      queuedUserTexts: ["verify package"],
      lastUserText: "keep going",
      cooldownUntil: 9999,
      replyBaselineAssistantKey: "old-baseline",
      lastProcessedAssistantKey: "old-reply",
    };
    const handoff = prepareConversationHandoff(source, "pending:new", 5000);

    expect(handoff.conversationId).toBe("pending:new");
    expect(handoff.repo).toBe("o/r");
    expect(handoff.idea).toBe(source.idea);
    expect(handoff.queuedUserTexts).toEqual(["verify package"]);
    expect(handoff.lastUserText).toBe("keep going");
    expect(handoff.phase).toBe("developing");
    expect(handoff.status).toBe("paused");
    expect(handoff.handoffPending).toBe(true);
    expect(handoff.cooldownUntil).toBeUndefined();
    expect(handoff.replyBaselineAssistantKey).toBeUndefined();
    expect(handoff.lastProcessedAssistantKey).toBeUndefined();

    const started = reduce(handoff, { type: "HANDOFF_READY" }, settings);
    expect(started.state.handoffPending).toBe(false);
    expect(started.state.status).toBe("inserting");
    expect(started.effects).toContainEqual({ do: "insertAndSend", kind: "handoff" });
  });
});

describe("state machine user recovery after handoff", () => {
  it("USER_REPLY sends the user's text with the marker re-arm", () => {
    const streaming = toStreaming(start());
    const paused = reduce(
      streaming,
      { type: "REPLY_COMPLETE", marker: marker("NEEDS_INPUT"), text: "" },
      settings,
    ).state;
    const { state, effects } = reduce(paused, { type: "USER_REPLY", text: "use sqlite" }, settings);
    expect(state.status).toBe("inserting");
    expect(effects).toContainEqual({ do: "insertAndSend", kind: "user_text", text: "use sqlite" });
  });

  it("ignores REPLY_COMPLETE arriving outside a streaming state", () => {
    const idle = newRunState("c1", 0);
    const result = reduce(
      idle,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    );
    expect(result.state).toBe(idle);
    expect(result.effects).toEqual([]);
  });

  it("caps the activity log", () => {
    let state = start();
    for (let i = 0; i < 260; i++) {
      state = reduce(state, { type: "USER_PAUSE" }, settings).state;
      state = reduce(state, { type: "USER_RESUME" }, settings).state;
    }
    expect(state.log.length).toBeLessThanOrEqual(200);
  });
});

function reserved(): RunState {
  return drive(toStreaming(start()), [
    { type: "USER_QUEUE_NEXT", text: "first" },
    { type: "USER_QUEUE_NEXT", text: "second" },
    { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
    { type: "COOLDOWN_ELAPSED" },
  ]).state;
}

describe("durable native draft receipts", () => {
  it("deduplicates native draft retries after serialization without dropping ordinary repeats", () => {
    const event = { type: "USER_QUEUE_NEXT", text: "draft", nativeDraft: true } as const;
    const accepted = reduce(toStreaming(start()), event, settings).state;
    const restored = JSON.parse(JSON.stringify(accepted)) as RunState;
    const retried = reduce(restored, event, settings);
    expect(retried.state.queuedUserTexts).toEqual(["draft"]);
    expect(retried.state.queuedDraftText).toBe("draft");
    expect(retried.effects).toEqual([]);
    const repeated = reduce(
      retried.state,
      { type: "USER_QUEUE_NEXT", text: "draft" },
      settings,
    ).state;
    expect(repeated.queuedUserTexts).toEqual(["draft", "draft"]);
  });

  it("allows another identical native draft after the previous clear is acknowledged", () => {
    const event = { type: "USER_QUEUE_NEXT", text: "draft", nativeDraft: true } as const;
    const accepted = reduce(toStreaming(start()), event, settings).state;
    const cleared = reduce(
      accepted,
      { type: "USER_QUEUE_DRAFT_CLEARED", text: "draft" },
      settings,
    ).state;
    expect(cleared.queuedDraftText).toBeUndefined();
    expect(reduce(cleared, event, settings).state.queuedUserTexts).toEqual(["draft", "draft"]);
  });

  it("does not acknowledge a different draft and releases a removed receipt", () => {
    const accepted = reduce(
      toStreaming(start()),
      { type: "USER_QUEUE_NEXT", text: "draft", nativeDraft: true },
      settings,
    ).state;
    expect(
      reduce(accepted, { type: "USER_QUEUE_DRAFT_CLEARED", text: "other" }, settings).state,
    ).toBe(accepted);
    const removed = reduce(accepted, { type: "USER_REMOVE_QUEUE", index: 0 }, settings).state;
    expect(removed.queuedDraftText).toBeUndefined();
  });
});

describe("queued delivery reservation", () => {
  it("restores the message to the front when insertion fails", () => {
    const result = reduce(reserved(), { type: "INSERT_FAIL", detail: "busy" }, settings).state;
    expect(result.queuedUserTexts).toEqual(["first", "second"]);
    expect(result.pendingQueuedUserText).toBeUndefined();
  });

  it("restores the message when paused before submission", () => {
    const result = reduce(reserved(), { type: "USER_PAUSE" }, settings).state;
    expect(result.queuedUserTexts).toEqual(["first", "second"]);
    expect(result.pendingQueuedUserText).toBeUndefined();
  });

  it("retains uncertain delivery and clears only on confirmed send", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const failed = reduce(sending, { type: "SEND_FAIL", detail: "unconfirmed" }, settings).state;
    expect(failed.pendingQueuedUserText).toBe("first");
    const confirmed = drive(sending, [{ type: "STREAM_STARTED" }, { type: "SEND_OK" }]).state;
    expect(confirmed.pendingQueuedUserText).toBeUndefined();
    expect(confirmed.queuedUserTexts).toEqual(["second"]);
  });

  it("requires explicit resolution and restores FIFO order without sending", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const failed = reduce(sending, { type: "SEND_FAIL", detail: "unconfirmed" }, settings).state;
    expect(reduce(failed, { type: "USER_RESUME" }, settings).state).toBe(failed);
    const result = reduce(failed, { type: "USER_RESOLVE_QUEUE", delivered: false }, settings);
    expect(result.state.queuedUserTexts).toEqual(["first", "second"]);
    expect(result.state.pendingQueuedUserText).toBeUndefined();
    expect(result.state.status).toBe("paused");
    expect(result.effects).toEqual([]);
  });

  it("allows explicit acknowledgment without sending or dropping later messages", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const event = { type: "USER_RESOLVE_QUEUE" as const, delivered: true };
    expect(reduce(sending, event, settings).state).toBe(sending);
    const paused = reduce(sending, { type: "USER_PAUSE" }, settings).state;
    const result = reduce(paused, event, settings);
    expect(result.state.queuedUserTexts).toEqual(["second"]);
    expect(result.state.pendingQueuedUserText).toBeUndefined();
    expect(result.effects).toEqual([]);
  });

  it("blocks a missing-marker nudge while a queue reservation remains", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const result = reduce(sending, { type: "REPLY_COMPLETE", marker: null, text: "" }, settings);
    expect(result.state.status).toBe("error");
    expect(result.state.pendingQueuedUserText).toBe("first");
    expect(result.effects.some((effect) => effect.do === "insertAndSend")).toBe(false);
  });
});

describe("deferred queued reply recovery", () => {
  it("consumes a deferred reply only after positive delivery evidence", () => {
    const sending = drive(reserved(), [
      { type: "INSERT_OK" },
      { type: "REPLY_EXPECTED", baselineUserKey: "turn:previous" },
    ]).state;
    const deferred = reduce(
      sending,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "", assistantKey: "turn:new" },
      settings,
    ).state;
    expect(deferred.status).toBe("error");
    expect(deferred.lastProcessedAssistantKey).toBeUndefined();
    const confirmed = reduce(deferred, { type: "QUEUE_DELIVERY_CONFIRMED" }, settings);
    expect(confirmed.state.pendingQueueReply).toBeUndefined();
    expect(confirmed.state.pendingQueuedUserText).toBeUndefined();
    expect(confirmed.state.lastProcessedAssistantKey).toBe("turn:new");
    expect(confirmed.state.status).toBe("cooldown");
    expect(confirmed.effects).toContainEqual({ do: "startCooldown", ms: 1000 });
  });

  it("preserves an explicit pause when delivery evidence arrives late", () => {
    const sending = drive(reserved(), [
      { type: "INSERT_OK" },
      { type: "REPLY_EXPECTED", baselineUserKey: "turn:previous" },
    ]).state;
    const deferred = reduce(
      sending,
      { type: "REPLY_COMPLETE", marker: marker("CONTINUE"), text: "" },
      settings,
    ).state;
    const paused = reduce(deferred, { type: "USER_PAUSE" }, settings).state;
    const result = reduce(paused, { type: "QUEUE_DELIVERY_CONFIRMED" }, settings);
    expect(result.state.status).toBe("paused");
    expect(result.state.pendingQueuedUserText).toBeUndefined();
    expect(result.effects).toEqual([]);
  });

  it("preserves a deferred Testing marker through explicit acknowledgment and resume", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const deferred = reduce(
      sending,
      { type: "REPLY_COMPLETE", marker: marker("TESTING"), text: "" },
      settings,
    ).state;
    const acknowledged = reduce(
      deferred,
      { type: "USER_RESOLVE_QUEUE", delivered: true },
      settings,
    ).state;
    expect(acknowledged.status).toBe("paused");
    expect(acknowledged.pendingQueueReply?.marker?.status).toBe("TESTING");
    const resumed = reduce(acknowledged, { type: "USER_RESUME" }, settings);
    expect(resumed.state.phase).toBe("testing");
    expect(resumed.state.status).toBe("awaiting_user");
    expect(resumed.state.pendingQueueReply).toBeUndefined();
    expect(resumed.effects.some((effect) => effect.do === "insertAndSend")).toBe(false);
  });

  it("processes a deferred reply when native Send confirmation arrives late", () => {
    const sending = drive(reserved(), [{ type: "INSERT_OK" }]).state;
    const deferred = reduce(
      sending,
      { type: "REPLY_COMPLETE", marker: marker("NEEDS_INPUT"), text: "" },
      settings,
    ).state;
    const confirmed = reduce(deferred, { type: "SEND_OK" }, settings);
    expect(confirmed.state.status).toBe("awaiting_user");
    expect(confirmed.state.pendingQueueReply).toBeUndefined();
    expect(confirmed.state.pendingQueuedUserText).toBeUndefined();
  });

  it("does not dispatch another message while delivery is uncertain", () => {
    const state = { ...reserved(), status: "cooldown" as const };
    const result = reduce(state, { type: "COOLDOWN_ELAPSED" }, settings);
    expect(result.state.status).toBe("error");
    expect(result.state.pendingQueuedUserText).toBe("first");
    expect(result.effects.some((effect) => effect.do === "insertAndSend")).toBe(false);
  });
});
