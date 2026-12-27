import { describe, expect, it, vi } from "vitest";
import {
  emitChatState,
  flushAsync,
  makeController,
  mocks,
  newRunState,
  reduce,
  RunController,
  settings,
  streamingState,
  watcher,
  type Controller,
} from "./run-controller-fixture";

describe("RunController repository discovery", () => {
  it("prefills an idle repository without sending or replacing the project brief", async () => {
    vi.useFakeTimers();
    const controller = makeController({ ...newRunState("c1", 1), idea: "Retain this brief" });
    mocks.latestRepository.mockReturnValue("mlookhere/Chat-FreePT");
    await vi.advanceTimersByTimeAsync(2000);
    expect(controller.state.repoName).toBe("mlookhere/Chat-FreePT");
    expect(controller.state.idea).toBe("Retain this brief");
    expect(controller.state.status).toBe("idle");
    expect(controller.state.repo).toBeUndefined();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("never replaces a manually entered repository", async () => {
    vi.useFakeTimers();
    const controller = makeController({ ...newRunState("c1", 1), repoName: "owner/selected" });
    mocks.latestRepository.mockReturnValue("owner/other");
    await vi.advanceTimersByTimeAsync(2000);
    expect(controller.state.repoName).toBe("owner/selected");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController recovery and disposal", () => {
  it("accepts a user reply after NEEDS_INPUT and re-enters streaming", async () => {
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: NEEDS_INPUT\nNOTE: choose a database");
    expect(controller.state.status).toBe("awaiting_user");

    controller.dispatch({ type: "USER_REPLY", text: "Use SQLite." });
    await flushAsync();

    expect(String(mocks.insertPrompt.mock.calls[0]?.[0])).toContain("Use SQLite.");
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("waits for a temporarily missing composer to restore before failing the send", async () => {
    vi.useFakeTimers();
    mocks.healthCheck
      .mockReturnValueOnce({ missing: ["composer"], degraded: [] })
      .mockReturnValueOnce({ missing: [], degraded: [] });
    const controller = makeController();

    controller.dispatch({
      type: "USER_START",
      idea: "build it",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    await flushAsync();

    expect(mocks.healthCheck).toHaveBeenCalledTimes(2);
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("rebases the watcher and reconciles the live reply when the page resumes", () => {
    const controller = makeController(streamingState());
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      el: document.createElement("div"),
      text: "Done.\nCHATFREEPT_STATUS: CONTINUE\nV: 1",
      key: "message:wake-reply",
    });

    window.dispatchEvent(new Event("pageshow"));

    expect(watcher().recoverFromWake).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("cooldown");
    controller.dispose();
  });

  it("pauses an active run when a page signal is detected", async () => {
    vi.useFakeTimers();
    mocks.scanPageSignals.mockReturnValue("rate-limit");
    const controller = makeController(streamingState());

    await vi.advanceTimersByTimeAsync(5_000);

    expect(controller.state.status).toBe("error");
    expect(controller.state.errorCode).toBe("rate-limited");
    controller.dispose();
  });
});

describe("RunController cancellation and draft protection", () => {
  it("cancels a pending cooldown when disposed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const initial = {
      ...streamingState(),
      status: "cooldown" as const,
      cooldownUntil: 20_100,
    };
    const controller = makeController(initial);

    controller.dispose();
    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
  });

  it("does not send after disposal while insertion is in flight", async () => {
    let finishInsert: ((value: { ok: boolean; strategy?: string }) => void) | undefined;
    mocks.insertPrompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishInsert = resolve;
        }),
    );
    const controller = makeController();

    controller.dispatch({
      type: "USER_START",
      idea: "build it",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);

    controller.dispose();
    finishInsert?.({ ok: true, strategy: "test" });
    await flushAsync();

    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(watcher().expectReply).not.toHaveBeenCalled();
  });

  it("preserves a user draft and fails safely instead of auto-continuing over it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    mocks.composerIsEmpty.mockReturnValue(false);
    const initial = {
      ...streamingState(),
      phase: "developing" as const,
      status: "cooldown" as const,
      cooldownUntil: 90_000,
    };
    const controller = makeController(initial);

    controller.dispatch({ type: "COOLDOWN_ELAPSED" });
    await vi.advanceTimersByTimeAsync(15_000);
    await flushAsync();

    expect(mocks.composerIsEmpty).toHaveBeenCalledTimes(4);
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("error");
    expect(controller.state.errorCode).toBe("composer-insert-failed");
    controller.dispose();
  });
});

describe("RunController concurrent native generation", () => {
  it("preserves the initial plan when a native send overtakes insertion", async () => {
    let finishInsert!: (result: { ok: boolean }) => void;
    mocks.insertPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInsert = resolve;
        }),
    );
    const controller = makeController();
    controller.dispatch({
      type: "USER_START",
      idea: "retain this project",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();
    emitChatState({ version: 1, event: "generation-start", requestId: "manual" });
    finishInsert({ ok: true });
    await flushAsync();

    expect(controller.state.status).toBe("paused");
    expect(controller.state.initialPlanPending).toBe(true);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("restores a reserved queue entry when native generation starts during insertion", async () => {
    vi.useFakeTimers();
    mocks.composerIsEmpty.mockReturnValue(false);
    const controller = makeController(streamingState());
    controller.dispatch({ type: "USER_QUEUE_NEXT", text: "preserve queued task" });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.state.pendingQueuedUserText).toBe("preserve queued task");

    watcher().streaming = true;
    controller.reconcile();
    expect(controller.state.status).toBe("paused");
    expect(controller.state.queuedUserTexts).toEqual(["preserve queued task"]);
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController network lifecycle", () => {
  it("blocks DOM completion throughout a known network request", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "active-tool" });
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      key: "message:partial",
      text: "CHATFREEPT_STATUS: Continue",
    });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    await vi.advanceTimersByTimeAsync(12_000);
    expect(controller.state.status).toBe("streaming");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "active-tool",
      marker: { status: "CONTINUE", version: 1, text: "CHATFREEPT_STATUS: Continue" },
    });
    expect(controller.state.status).toBe("cooldown");
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("defers a network marker until the visible tool finishes", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    mocks.toolCallIndicatorVisible.mockReturnValue(true);
    emitChatState({ version: 1, event: "generation-start", requestId: "tool" });
    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "tool",
      marker: { status: "TESTING", version: 1, text: "CHATFREEPT_STATUS: Testing" },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controller.state.status).toBe("streaming");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    mocks.toolCallIndicatorVisible.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");
    controller.dispose();
  });
});

describe("RunController network conversation isolation", () => {
  it("rejects lifecycle signals scoped to another conversation", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({
      version: 1,
      event: "generation-start",
      conversationId: "c1",
      requestId: "active",
    });
    emitChatState({
      version: 1,
      event: "generation-interrupted",
      conversationId: "foreign",
    });
    emitChatState({
      version: 1,
      event: "generation-complete",
      conversationId: "foreign",
      requestId: "active",
      marker: { status: "CONTINUE", version: 1, text: "CHATFREEPT_STATUS: Continue" },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controller.state.status).toBe("streaming");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    emitChatState({
      version: 1,
      event: "generation-complete",
      conversationId: "c1",
      requestId: "active",
      marker: { status: "CONTINUE", version: 1, text: "CHATFREEPT_STATUS: Continue" },
    });
    expect(controller.state.status).toBe("cooldown");
    controller.dispose();
  });
});

describe("RunController stream status correlation", () => {
  it("does not use an older or unscoped status poll to finish an active generation", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "current" });
    for (const generationRequestId of ["older", null, "current"]) {
      emitChatState({
        version: 1,
        event: "stream-status",
        requestId: "poll",
        generationRequestId,
        status: "COMPLETE",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(controller.state.status).toBe("streaming");
      expect(mocks.clickSend).not.toHaveBeenCalled();
    }
    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "current",
      marker: { status: "TESTING", version: 1, text: "CHATFREEPT_STATUS: Testing" },
    });
    expect(controller.state.status).toBe("awaiting_user");
    controller.dispose();
  });

  it("rejects a delayed poll for a generation no longer tracked", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({
      version: 1,
      event: "stream-status",
      requestId: "old-poll",
      generationRequestId: "old-generation",
      status: "COMPLETE",
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.nudges).toBe(0);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController unconfirmed transport closure", () => {
  it("ignores a partial marker until a correlated completed native turn is available", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "partial" });
    emitChatState({
      version: 1,
      event: "generation-unconfirmed",
      requestId: "partial",
      reason: "missing-terminal-frame",
    });
    const text = "CHATFREEPT_STATUS: Testing";
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({ key: "message:partial", text });
    watcher().callbacks.onComplete(text);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(controller.state.status).toBe("streaming");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    emitChatState({
      version: 1,
      event: "stream-status",
      generationRequestId: "partial",
      status: "COMPLETE",
    });
    mocks.completedCheckpoint.mockReturnValue({
      key: "message:partial",
      text,
      marker: { status: "TESTING", version: 1, raw: text },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController missing network completion", () => {
  it("recovers a completed native checkpoint only after matching status and idle UI", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "active" });
    const text = "CHATFREEPT_STATUS: Testing";
    mocks.completedCheckpoint.mockReturnValue({
      key: "message:final",
      text,
      marker: { status: "TESTING", version: 1, raw: text },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("streaming");

    mocks.toolCallIndicatorVisible.mockReturnValue(true);
    emitChatState({
      version: 1,
      event: "stream-status",
      generationRequestId: "active",
      status: "COMPLETE",
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(controller.state.status).toBe("streaming");

    mocks.toolCallIndicatorVisible.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");
    expect(controller.state.lastProcessedAssistantKey).toBe("message:final");
    emitChatState({ version: 1, event: "generation-complete", requestId: "active" });
    expect(controller.state.status).toBe("awaiting_user");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("does not recover an old checkpoint or carry the hint into a new generation", async () => {
    vi.useFakeTimers();
    const controller = makeController({
      ...streamingState(),
      replyBaselineAssistantKey: "message:old",
    });
    emitChatState({ version: 1, event: "generation-start", requestId: "old" });
    emitChatState({
      version: 1,
      event: "stream-status",
      generationRequestId: "old",
      status: "COMPLETE",
    });
    const text = "CHATFREEPT_STATUS: Continue";
    const marker = { status: "CONTINUE", version: 1, raw: text };
    mocks.completedCheckpoint.mockReturnValue({ key: "message:old", text, marker });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("streaming");

    emitChatState({ version: 1, event: "generation-start", requestId: "new" });
    mocks.completedCheckpoint.mockReturnValue({ key: "message:new", text, marker });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(controller.state.status).toBe("streaming");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController network completion reconciliation", () => {
  it("ignores completion and abort events from a superseded network request", () => {
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "older" });
    emitChatState({ version: 1, event: "generation-start", requestId: "current" });
    emitChatState({ version: 1, event: "generation-complete", requestId: "older" });
    emitChatState({ version: 1, event: "generation-aborted", requestId: "older" });
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.nudges).toBe(0);

    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "current",
      marker: { status: "CONTINUE", version: 1, text: "CHATFREEPT_STATUS: Continue" },
    });
    expect(controller.state.status).toBe("cooldown");
    expect(controller.state.lastProcessedAssistantKey).toBe("network:current");
    controller.dispose();
  });

  it("recovers a delayed native Testing marker after a markerless network completion", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-complete", requestId: "markerless" });
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.nudges).toBe(0);

    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      key: "message:late-testing",
      text: "CHATFREEPT_STATUS: Testing",
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");
    expect(controller.state.nudges).toBe(0);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it.each(["streaming", "tool"] as const)(
    "defers markerless completion while native %s activity remains",
    async (activity) => {
      vi.useFakeTimers();
      const controller = makeController(streamingState());
      watcher().streaming = activity === "streaming";
      mocks.toolCallIndicatorVisible.mockReturnValue(activity === "tool");
      emitChatState({ version: 1, event: "generation-complete", requestId: "active" });

      await vi.advanceTimersByTimeAsync(4_500);
      expect(controller.state.status).toBe("streaming");
      expect(controller.state.nudges).toBe(0);
      expect(mocks.clickSend).not.toHaveBeenCalled();

      watcher().streaming = false;
      mocks.toolCallIndicatorVisible.mockReturnValue(false);
      watcher().callbacks.onComplete("CHATFREEPT_STATUS: Needs input");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(controller.state.status).toBe("awaiting_user");
      expect(controller.state.nudges).toBe(0);
      controller.dispose();
    },
  );

  it("invalidates a pending markerless fallback when a new request starts", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    emitChatState({ version: 1, event: "generation-start", requestId: "old" });
    emitChatState({ version: 1, event: "generation-complete", requestId: "old" });
    emitChatState({ version: 1, event: "generation-start", requestId: "new" });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.nudges).toBe(0);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("uses network completion with a marker even when transcript selectors see nothing", () => {
    vi.useFakeTimers();
    vi.setSystemTime(35_000);
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "turn-1",
      marker: {
        status: "CONTINUE",
        version: 1,
        text: "CHATFREEPT_STATUS: CONTINUE\nV: 1",
      },
    });

    expect(controller.state.status).toBe("cooldown");
    expect(controller.state.lastProcessedAssistantKey).toBe("network:turn-1");
    expect(controller.state.lastLifecycleSignal).toBe("generation-complete");
    controller.dispose();
  });
});

describe("RunController permission recovery", () => {
  it("pauses for GitHub permission without clicking the native control", () => {
    const controller = makeController(streamingState());
    const button = document.createElement("button");
    button.textContent = "Continue";
    const click = vi.spyOn(button, "click");
    mocks.queryGuideTarget.mockImplementation((id: string) =>
      id === "githubPermissionPrompt" ? button : null,
    );

    emitChatState({
      version: 1,
      event: "generation-interrupted",
      requestId: "turn-permission",
      reason: "stop_conversation",
    });

    expect(click).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("paused");
    expect(controller.state.lastLifecycleSignal).toBe("permission-required");
    controller.dispose();
  });

  it("pauses durably when a delayed permission prompt appears", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "generation-interrupted",
      requestId: "turn-permission-delayed",
      reason: "stop_conversation",
    });
    expect(controller.state.status).toBe("paused");

    const button = document.createElement("button");
    button.textContent = "Continue";
    const click = vi.spyOn(button, "click");
    mocks.queryGuideTarget.mockImplementation((id: string) =>
      id === "githubPermissionPrompt" ? button : null,
    );

    await vi.advanceTimersByTimeAsync(6_000);
    controller.dispatch({ type: "USER_RESUME" });
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("paused");
    expect(controller.state.lastLifecycleSignal).toBe("permission-required");
    controller.dispose();
  });

  it("recovers when the user handles the permission prompt before the heartbeat", () => {
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "generation-interrupted",
      requestId: "turn-user-permission",
      reason: "stop_conversation",
    });
    expect(controller.state.status).toBe("paused");

    emitChatState({
      version: 1,
      event: "generation-start",
      requestId: "turn-user-permission-resumed",
    });

    expect(controller.state.status).toBe("streaming");
    expect(controller.state.lastLifecycleSignal).toBe("generation-start");
    controller.dispose();
  });

  it("captures the latest visible user message when manually resuming", () => {
    let state = streamingState();
    state = reduce(
      state,
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    const controller = makeController(state);
    mocks.lastUserMessageText.mockReturnValue("I approved the GitHub prompt");

    controller.dispatch({ type: "USER_RESUME" });

    expect(controller.state.lastUserText).toBe("I approved the GitHub prompt");
    expect(controller.state.status).toBe("cooldown");
    expect(controller.state.lastLifecycleSignal).toBe("interruption-resumed");
    controller.dispose();
  });
});

describe("RunController durable permission recovery", () => {
  it("does not auto-submit after a permission prompt disappears or the page reloads", async () => {
    vi.useFakeTimers();
    const first = makeController(streamingState());
    mocks.queryGuideTarget.mockReturnValue(document.createElement("div"));
    emitChatState({ version: 1, event: "generation-interrupted" });
    expect(first.state.lastLifecycleSignal).toBe("permission-required");
    const saved = first.state;
    first.dispose();
    mocks.queryGuideTarget.mockReturnValue(null);
    const controller = makeController(saved);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.state.status).toBe("paused");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    emitChatState({ version: 1, event: "generation-start", requestId: "approved" });
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});

describe("RunController interrupted network lifecycle", () => {
  it("treats ChatGPT stop_conversation as a transient pause and automatically continues", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "generation-interrupted",
      requestId: "turn-stop",
      reason: "stop_conversation",
    });

    expect(controller.state.status).toBe("paused");
    expect(controller.state.pauseReason).toContain("stopped");
    expect(controller.state.lastLifecycleSignal).toBe("generation-interrupted");

    await vi.advanceTimersByTimeAsync(2_600);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("uses COMPLETE stream_status only as a delayed missing-marker fallback", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "stream-status",
      requestId: "status-1",
      status: "COMPLETE",
    });
    expect(controller.state.status).toBe("streaming");

    await vi.advanceTimersByTimeAsync(1_500);
    await flushAsync();

    expect(controller.state.nudges).toBe(1);
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});

describe("RunController deferred interruption recovery", () => {
  it("rechecks a transient interruption until tool activity clears, then sends once", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    mocks.toolCallIndicatorVisible.mockReturnValue(true);
    emitChatState({ version: 1, event: "generation-aborted", reason: "AbortError" });

    await vi.advanceTimersByTimeAsync(6_000);
    expect(controller.state.status).toBe("paused");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    mocks.toolCallIndicatorVisible.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");

    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("persists an explicit pause and cancels automatic interruption recovery", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    mocks.toolCallIndicatorVisible.mockReturnValue(true);
    emitChatState({ version: 1, event: "generation-aborted", reason: "AbortError" });
    await vi.advanceTimersByTimeAsync(3_000);

    controller.dispatch({ type: "USER_PAUSE" });
    expect(controller.state.pauseReason).toBe("Paused by you");
    expect(controller.state.lastLifecycleSignal).not.toBe("generation-interrupted");
    const saved = controller.state;
    controller.dispose();

    mocks.toolCallIndicatorVisible.mockReturnValue(false);
    const restored = makeController(saved);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(restored.state.status).toBe("paused");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    restored.dispose();
  });
});

describe("RunController manual network lifecycle", () => {
  it("resumes a manual user turn from awaiting_user using the network start signal", () => {
    let state = streamingState();
    state = reduce(
      state,
      {
        type: "REPLY_COMPLETE",
        marker: { status: "NEEDS_INPUT", version: 1, raw: "NEEDS_INPUT" },
        text: "",
      },
      settings,
    ).state;
    const controller = makeController(state);
    expect(controller.state.status).toBe("awaiting_user");

    emitChatState({ version: 1, event: "generation-start", requestId: "manual-1" });
    expect(controller.state.status).toBe("streaming");

    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "manual-1",
      marker: {
        status: "CONTINUE",
        version: 1,
        text: "CHATFREEPT_STATUS: CONTINUE\nV: 1",
      },
    });
    expect(controller.state.status).toBe("cooldown");
    controller.dispose();
  });

  it("cancels a pending cooldown when a user edits or sends a manual turn", () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    expect(controller.state.status).toBe("cooldown");

    emitChatState({ version: 1, event: "generation-start", requestId: "edit-1" });
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.cooldownUntil).toBeUndefined();
    controller.dispose();
  });

  it("pauses on an aborted turn even without a preceding stop request", () => {
    const controller = makeController(streamingState());
    emitChatState({
      version: 1,
      event: "generation-aborted",
      requestId: "turn-abort",
      reason: "AbortError",
    });
    expect(controller.state.status).toBe("paused");
    expect(controller.state.nudges).toBe(0);
    controller.dispose();
  });

  it("ignores a later aborted clone after an explicit stop", () => {
    const controller = makeController(streamingState());

    emitChatState({
      version: 1,
      event: "generation-interrupted",
      requestId: "turn-2",
      reason: "stop_conversation",
    });
    emitChatState({
      version: 1,
      event: "generation-aborted",
      requestId: "turn-2",
      reason: "AbortError",
    });

    expect(controller.state.status).toBe("paused");
    expect(controller.state.nudges).toBe(0);
    controller.dispose();
  });
});

describe("RunController runtime reconciliation", () => {
  it("self-heals a missed completion event and auto-continues from the live marker", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    const controller = makeController(streamingState());
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      el: document.createElement("div"),
      text: "Finished.\nCHATFREEPT_STATUS: CONTINUE\nV: 1",
      key: "message:new-reply",
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("cooldown");

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.autoSends).toBe(1);
    controller.dispose();
  });

  it("never consumes the pre-send assistant turn as the expected reply", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(45_000);
    const initial = {
      ...streamingState(),
      replyBaselineAssistantKey: "message:old-reply",
    };
    const controller = makeController(initial);
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      el: document.createElement("div"),
      text: "Old.\nCHATFREEPT_STATUS: CONTINUE\nV: 1",
      key: "message:old-reply",
    });

    await vi.advanceTimersByTimeAsync(6_000);
    await flushAsync();

    expect(controller.state.status).toBe("streaming");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("settles a fresh marker-less reply through the existing recovery nudge path", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const controller = makeController(streamingState());
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      el: document.createElement("div"),
      text: "I finished, but forgot the protocol footer.",
      key: "message:no-marker",
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.state.status).toBe("streaming");

    await vi.advanceTimersByTimeAsync(2_000);
    await flushAsync();

    expect(controller.state.nudges).toBe(1);
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("repairs an expired persisted cooldown immediately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000);
    const initial = {
      ...streamingState(),
      phase: "developing" as const,
      status: "cooldown" as const,
      cooldownUntil: 59_000,
    };

    const controller = makeController(initial);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.autoSends).toBe(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});

describe("RunController interrupted reload recovery", () => {
  function staleInterruptedState(queued = true): ReturnType<typeof newRunState> {
    let state = streamingState();
    if (queued) {
      state = reduce(
        state,
        { type: "USER_QUEUE_NEXT", text: "make the transition seamless" },
        settings,
      ).state;
    }
    state = reduce(
      state,
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    return { ...state, status: "streaming" };
  }

  it("sends the queued message once after reloading a phantom stream", async () => {
    vi.useFakeTimers();
    const controller = makeController(staleInterruptedState());

    await vi.advanceTimersByTimeAsync(2_600);
    await flushAsync();

    expect(String(mocks.insertPrompt.mock.calls[0]?.[0])).toContain("make the transition seamless");
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.queuedUserTexts).toBeUndefined();
    expect(controller.state.status).toBe("streaming");

    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("does not recover over a real active generation", async () => {
    vi.useFakeTimers();
    const controller = makeController(staleInterruptedState());
    watcher().streaming = true;

    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();

    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.lastLifecycleSignal).toBe("generation-start");
    controller.dispose();
  });

  it("lets a fresh assistant marker win over reload recovery", async () => {
    vi.useFakeTimers();
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      el: document.createElement("div"),
      text: "Need a choice.\nCHATFREEPT_STATUS: NEEDS_INPUT\nV: 1",
      key: "message:fresh-after-reload",
    });
    const controller = makeController(staleInterruptedState());

    await vi.advanceTimersByTimeAsync(3_000);
    await flushAsync();

    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.lastMarker?.status).toBe("NEEDS_INPUT");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("falls back to normal auto-continue when no queued message exists", async () => {
    vi.useFakeTimers();
    const controller = makeController(staleInterruptedState(false));

    await vi.advanceTimersByTimeAsync(2_600);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.autoSends).toBe(1);
    controller.dispose();
  });
});

describe("RunController max-length interruption handoff", () => {
  it("detects the full-chat alert while interrupted rather than auto-resuming", async () => {
    vi.useFakeTimers();
    const handoff = vi.fn();
    const interrupted = reduce(
      streamingState(),
      { type: "STREAM_INTERRUPTED", reason: "Generation stopped in ChatGPT" },
      settings,
    ).state;
    mocks.scanPageSignals.mockReturnValue("conversation-full");
    const controller = new RunController(interrupted, settings, {
      onChange: vi.fn(),
      onShowCompletion: vi.fn(),
      onConversationHandoff: handoff,
    });

    await vi.advanceTimersByTimeAsync(2_100);
    await flushAsync();

    expect(handoff).toHaveBeenCalledTimes(1);
    expect(controller.state.handoffStarted).toBe(true);
    expect(controller.state.status).toBe("paused");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await flushAsync();
    expect(handoff).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("prioritizes the recorded max-length alert over an empty watcher completion", async () => {
    const handoff = vi.fn();
    const controller = new RunController(streamingState(), settings, {
      onChange: vi.fn(),
      onShowCompletion: vi.fn(),
      onConversationHandoff: handoff,
    });
    mocks.scanPageSignals.mockReturnValue("conversation-full");

    watcher().callbacks.onComplete("");
    await flushAsync();

    expect(handoff).toHaveBeenCalledTimes(1);
    expect(controller.state.handoffStarted).toBe(true);
    expect(controller.state.status).toBe("paused");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("prioritizes the recorded max-length alert over an empty network completion", async () => {
    const handoff = vi.fn();
    const controller = new RunController(streamingState(), settings, {
      onChange: vi.fn(),
      onShowCompletion: vi.fn(),
      onConversationHandoff: handoff,
    });
    mocks.scanPageSignals.mockReturnValue("conversation-full");

    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "max-length",
      marker: null,
    });
    await flushAsync();

    expect(handoff).toHaveBeenCalledTimes(1);
    expect(controller.state.handoffStarted).toBe(true);
    expect(controller.state.lastMarker).toBeUndefined();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("blocks a scheduled continuation if the max-length banner appears before send", async () => {
    vi.useFakeTimers();
    const handoff = vi.fn();
    const controller = new RunController(streamingState(), settings, {
      onChange: vi.fn(),
      onShowCompletion: vi.fn(),
      onConversationHandoff: handoff,
    });
    controller.dispatch({
      type: "REPLY_COMPLETE",
      marker: { status: "CONTINUE", version: 1, raw: "Continue" },
      text: "More work remains",
    });
    expect(controller.state.status).toBe("cooldown");
    mocks.scanPageSignals.mockReturnValue("conversation-full");

    await vi.advanceTimersByTimeAsync(110);
    await flushAsync();

    expect(handoff).toHaveBeenCalledTimes(1);
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.handoffStarted).toBe(true);
    controller.dispose();
  });

  it("never rolls over from a deliberate user pause", async () => {
    vi.useFakeTimers();
    const handoff = vi.fn();
    const paused = reduce(streamingState(), { type: "USER_PAUSE" }, settings).state;
    mocks.scanPageSignals.mockReturnValue("conversation-full");
    const controller = new RunController(paused, settings, {
      onChange: vi.fn(),
      onShowCompletion: vi.fn(),
      onConversationHandoff: handoff,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await flushAsync();
    expect(handoff).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("paused");
    controller.dispose();
  });
});

describe("RunController stale stream isolation", () => {
  it("keeps NEEDS_INPUT stable when stale start and stuck signals arrive", () => {
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: NEEDS_INPUT\nNOTE: wait for approval");
    expect(controller.state.status).toBe("awaiting_user");

    watcher().callbacks.onStart();
    watcher().callbacks.onStuck();

    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.errorCode).toBeUndefined();
    controller.dispose();
  });

  it("keeps Testing stable when stale watcher signals arrive", () => {
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete(
      "CHATFREEPT_STATUS: Testing\nNOTE: verify the extension in Chrome",
    );
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");

    watcher().callbacks.onStart();
    watcher().callbacks.onStuck();

    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.phase).toBe("testing");
    expect(controller.state.errorCode).toBeUndefined();
    controller.dispose();
  });
});

describe("native reply lifecycle fallback", () => {
  it("resumes a managed test response from the native stop signal without network events", () => {
    const controller = makeController({
      ...streamingState(),
      phase: "testing",
      status: "awaiting_user",
    });

    mocks.lastMessageRole.mockReturnValue("user");
    watcher().streaming = true;
    watcher().callbacks.onStart();

    expect(controller.state.phase).toBe("developing");
    expect(controller.state.status).toBe("streaming");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("manual checkpoint resume", () => {
  const waitingText = "CHATFREEPT_STATUS: Needs input\nNOTE: external execution required";

  function waitingController(): Controller {
    const controller = makeController(streamingState());
    mocks.lastAssistantMessage.mockReturnValue({ key: "old", text: waitingText });
    mocks.lastMessageRole.mockReturnValue("assistant");
    watcher().callbacks.onComplete(waitingText);
    return controller;
  }

  it("schedules a continuation from the same checkpoint on explicit resume", () => {
    const controller = waitingController();
    controller.dispatch({ type: "USER_RESUME" });
    expect(controller.state.status).toBe("cooldown");
    expect(controller.state.lastLifecycleSignal).toBe("checkpoint-resumed");
    controller.dispose();
  });

  it.each([false, true])("attaches after a native user send (Stop visible: %s)", async (busy) => {
    const controller = waitingController();
    mocks.lastMessageRole.mockReturnValue("user");
    mocks.lastUserMessageText.mockReturnValue("Here is the requested answer");
    watcher().streaming = busy;
    controller.dispatch({ type: "USER_RESUME" });
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.lastUserText).toBe("Here is the requested answer");
    expect(controller.state.replyBaselineAssistantKey).toBe("old");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    watcher().streaming = false;
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({ key: "new", text: "CHATFREEPT_STATUS: Continue" });
    controller.reconcile();
    await flushAsync();
    expect(controller.state.status).toBe("cooldown");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("stays waiting when no visible reply can be established", () => {
    const controller = waitingController();
    mocks.lastMessageRole.mockReturnValue(null);
    controller.dispatch({ type: "USER_RESUME" });
    expect(controller.state.status).toBe("awaiting_user");
    expect(controller.state.pauseReason).toContain("No new reply");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("consumes a new completed marker even after a network terminal checkpoint", () => {
    const controller = makeController(streamingState());
    emitChatState({
      version: 1,
      event: "generation-complete",
      requestId: "old",
      marker: { status: "NEEDS_INPUT", version: 1, text: waitingText },
    });
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({ key: "new", text: "CHATFREEPT_STATUS: Continue" });
    controller.reconcile();
    expect(controller.state.status).toBe("cooldown");
    controller.dispose();
  });

  it("repairs persisted streaming state stranded at a completed waiting checkpoint", () => {
    const initial = waitingController();
    const state = { ...initial.state, status: "streaming" as const };
    initial.dispose();
    const controller = makeController(state);
    controller.reconcile();
    expect(controller.state.status).toBe("awaiting_user");
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    controller.dispose();
  });
});
