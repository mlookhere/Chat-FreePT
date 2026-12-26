import { describe, expect, it, vi } from "vitest";
import { buildHandoffPrompt } from "../src/common/prompts";
import { prepareConversationHandoff } from "../src/common/state-machine";
import {
  buildUserReply,
  flushAsync,
  makeAccessTraceController,
  makeController,
  mocks,
  streamingState,
  watcher,
  type Controller,
} from "./run-controller-fixture";

describe("RunController state persistence", () => {
  it("serializes writes and flushes the final repository snapshot", async () => {
    const savedRepos: string[] = [];
    const resolvers: Array<() => void> = [];
    mocks.saveRun.mockImplementation(
      (state: { repoName: string }) =>
        new Promise<void>((resolve) => {
          savedRepos.push(state.repoName);
          resolvers.push(resolve);
        }),
    );

    const controller = makeController();
    controller.dispatch({
      type: "USER_UPDATE_DRAFT",
      repoName: "owner/first",
      idea: "first",
    });
    controller.dispatch({
      type: "USER_UPDATE_DRAFT",
      repoName: "owner/latest",
      idea: "latest",
    });
    await flushAsync();

    expect(savedRepos).toEqual(["owner/first"]);

    resolvers.shift()?.();
    await flushAsync();
    expect(savedRepos).toEqual(["owner/first", "owner/latest"]);

    const flush = controller.flushState();
    resolvers.shift()?.();
    await flushAsync();
    expect(savedRepos).toEqual(["owner/first", "owner/latest", "owner/latest"]);

    resolvers.shift()?.();
    await flush;
    controller.dispose();
  });
});

describe("RunController conversation ownership transfer", () => {
  it("serializes adoption between old and new writes without losing queued changes", async () => {
    const controller = makeController();
    let complete!: () => void;
    controller.dispatch({
      type: "USER_UPDATE_DRAFT",
      idea: "before transfer",
      repoName: "owner/project",
    });
    const transfer = controller.transferConversationId(
      (snapshot) =>
        new Promise((resolve) => {
          complete = () => resolve({ ...snapshot, conversationId: "permanent-id" });
        }),
    );
    await flushAsync();
    controller.dispatch({
      type: "USER_UPDATE_DRAFT",
      idea: "during transfer",
      repoName: "owner/project",
    });
    await flushAsync();
    expect(mocks.saveRun).toHaveBeenCalledTimes(1);
    complete();
    expect(await transfer).toBe(true);
    expect(await controller.flushState()).toBe(true);
    expect(controller.state.conversationId).toBe("permanent-id");
    expect(controller.state.idea).toBe("during transfer");
    const writes = mocks.saveRun.mock.calls.map(([snapshot]) => snapshot);
    expect(writes.slice(1).every((snapshot) => snapshot.conversationId === "permanent-id")).toBe(
      true,
    );
    expect(writes.at(-1)?.idea).toBe("during transfer");
    controller.dispose();
  });

  it("retains source identity when transfer is rejected", async () => {
    const controller = makeController();
    const source = controller.state.conversationId;
    expect(await controller.transferConversationId(async () => null)).toBe(false);
    expect(await controller.flushState()).toBe(true);
    expect(controller.state.conversationId).toBe(source);
    expect(mocks.saveRun.mock.calls.at(-1)?.[0].conversationId).toBe(source);
    controller.dispose();
  });
});

describe("RunController durable queue acceptance", () => {
  it("reports the actual storage result for an accepted queue event", async () => {
    const controller = makeController(streamingState());
    expect(await controller.dispatch({ type: "USER_QUEUE_NEXT", text: "first" })).toBe(true);
    mocks.saveRun
      .mockRejectedValueOnce(new Error("storage unavailable"))
      .mockRejectedValueOnce(new Error("storage still unavailable"));
    expect(await controller.dispatch({ type: "USER_QUEUE_NEXT", text: "second" })).toBe(false);
    expect(controller.state.queuedUserTexts).toEqual(["first", "second"]);
    controller.dispose();
  });

  it("retries a transient queue save without enqueueing the message again", async () => {
    const controller = makeController(streamingState());
    mocks.saveRun.mockRejectedValueOnce(new Error("temporary storage failure"));
    expect(await controller.dispatch({ type: "USER_QUEUE_NEXT", text: "one message" })).toBe(true);
    expect(mocks.saveRun).toHaveBeenCalledTimes(2);
    expect(mocks.saveRun.mock.calls[0]?.[0]).toBe(mocks.saveRun.mock.calls[1]?.[0]);
    expect(controller.state.queuedUserTexts).toEqual(["one message"]);
    controller.dispose();
  });

  it("retries native draft clear acknowledgment as the same snapshot", async () => {
    const controller = makeController({ ...streamingState(), queuedDraftText: "draft" });
    mocks.saveRun.mockRejectedValueOnce(new Error("temporary storage failure"));
    expect(await controller.dispatch({ type: "USER_QUEUE_DRAFT_CLEARED", text: "draft" })).toBe(
      true,
    );
    expect(mocks.saveRun).toHaveBeenCalledTimes(2);
    expect(mocks.saveRun.mock.calls[0]?.[0]).toBe(mocks.saveRun.mock.calls[1]?.[0]);
    expect(controller.state.queuedDraftText).toBeUndefined();
    controller.dispose();
  });

  it("does not report acceptance for a rejected queue event", () => {
    const controller = makeController();
    expect(controller.dispatch({ type: "USER_QUEUE_NEXT", text: "not running" })).toBeUndefined();
    expect(mocks.saveRun).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController persistence before sending", () => {
  it("waits for the project snapshot before writing into the native composer", async () => {
    let releaseSave!: () => void;
    mocks.saveRun.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    const controller = makeController();
    controller.dispatch({
      type: "USER_START",
      idea: "preserve the project",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();

    releaseSave();
    await flushAsync();
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("does not insert or send when the project snapshot fails to save", async () => {
    mocks.saveRun.mockRejectedValueOnce(new Error("storage unavailable"));
    const controller = makeController();
    controller.dispatch({
      type: "USER_START",
      idea: "retain this project",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();

    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("error");
    expect(controller.state.idea).toBe("retain this project");
    expect(controller.state.pauseReason).toContain("project state was not saved");
    controller.dispose();
  });
});

describe("RunController native project brief", () => {
  it("preserves the native brief until persistence and aborts if the draft changed", async () => {
    let releaseSave!: () => void;
    mocks.saveRun.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    mocks.clearNativeDraft.mockReturnValue(false);
    const controller = makeController();
    const draft = {
      editor: document.createElement("div"),
      form: document.createElement("form"),
      text: "native brief",
      html: "native brief",
    };
    controller.dispatch(
      { type: "USER_START", idea: draft.text, repoMode: "existing", repoName: "owner/project" },
      draft,
    );
    await flushAsync();
    expect(mocks.clearNativeDraft).not.toHaveBeenCalled();
    releaseSave();
    await flushAsync();
    expect(mocks.clearNativeDraft).toHaveBeenCalledWith(draft);
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.idea).toBe("native brief");
    expect(controller.state.status).toBe("error");
    controller.dispose();
  });
});

describe("RunController continuation recovery", () => {
  it("requests fresh status instead of replaying an unmarked completed reply on Resume", async () => {
    const controller = makeController({
      ...streamingState(),
      status: "paused",
      nudges: 1,
      lastProcessedAssistantKey: "previous",
    });
    mocks.lastMessageRole.mockReturnValue("assistant");
    mocks.lastAssistantMessage.mockReturnValue({
      key: "finished",
      text: "Completed work without a status marker.",
      marker: null,
    });

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.insertPrompt.mock.calls[0]?.[0]).toContain("status block");
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.replyBaselineAssistantKey).toBe("finished");
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});

describe("RunController initial prompt formatting", () => {
  it.each([
    ["build it", true],
    ["build it\n  with indentation", { verbatim: "build it\n  with indentation" }],
  ])("uses the same initial prompt verification for insertion and Send", async (idea, mode) => {
    const controller = makeController();
    controller.dispatch({
      type: "USER_START",
      idea: idea as string,
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();
    expect(mocks.insertPrompt.mock.calls[0]?.[2]).toEqual(mode);
    expect(mocks.clickSend.mock.calls[0]?.[4]).toEqual(mode);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});

describe("RunController initial planning recovery", () => {
  const start = {
    type: "USER_START",
    idea: "saved project brief",
    repoMode: "existing",
    repoName: "owner/project",
  } as const;

  it("retries a confirmed insertion failure with the saved brief", async () => {
    mocks.insertPrompt.mockResolvedValueOnce({ ok: false, error: "editor unavailable" });
    const controller = makeController();
    controller.dispatch(start);
    await flushAsync();
    expect(controller.state.initialPlanPending).toBe(true);
    expect(mocks.clickSend).not.toHaveBeenCalled();

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.insertPrompt.mock.calls[1]?.[0]).toBe(mocks.insertPrompt.mock.calls[0]?.[0]);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.initialPlanPending).toBeUndefined();
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("retries after the final pre-send checkpoint fails to persist", async () => {
    mocks.saveRun.mockResolvedValueOnce(undefined);
    mocks.saveRun.mockRejectedValueOnce(new Error("storage unavailable"));
    mocks.saveRun.mockRejectedValueOnce(new Error("storage unavailable"));
    const controller = makeController();
    controller.dispatch(start);
    await flushAsync();
    expect(controller.state.initialPlanPending).toBe(true);
    expect(mocks.clickSend).not.toHaveBeenCalled();

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("does not replay an initial plan when send delivery is uncertain", async () => {
    mocks.clickSend.mockResolvedValueOnce({ ok: false, error: "confirmation timeout" });
    const controller = makeController();
    controller.dispatch(start);
    await flushAsync();
    expect(controller.state.initialPlanPending).toBeUndefined();
    expect(controller.state.status).toBe("error");

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("clears a matching native brief only after explicit retry acceptance", async () => {
    const controller = makeController();
    const draft = {
      editor: document.createElement("div"),
      form: document.createElement("form"),
      text: start.idea,
      html: start.idea,
    };
    mocks.clearNativeDraft.mockReturnValueOnce(false);
    controller.dispatch(start, draft);
    await flushAsync();
    expect(controller.state.status).toBe("error");
    mocks.captureNativeDraft.mockReturnValue(draft);

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.clearNativeDraft).toHaveBeenCalledTimes(2);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("leaves an unsubmitted reloaded plan paused until explicit resume", async () => {
    const initial = makeController();
    initial.dispatch(start);
    const snapshot = initial.state;
    initial.dispose();
    const controller = makeController(snapshot);
    await flushAsync();
    expect(controller.state.status).toBe("paused");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});

describe("RunController rollover submission recovery", () => {
  function handoffController(): Controller {
    const source = { ...streamingState(), phase: "developing" as const };
    return makeController(prepareConversationHandoff(source, "pending:receipt", 2));
  }

  it("sends a staged rollover seed once with native whitespace reflow", async () => {
    const controller = handoffController();
    const prompt = buildHandoffPrompt(controller.state);
    mocks.composerIsEmpty.mockReturnValue(false);
    mocks.composerMatchesPrompt.mockImplementation(
      (text, mode) => text === prompt && mode === true,
    );
    controller.dispatch({ type: "HANDOFF_READY" });
    await flushAsync();
    expect(mocks.insertPrompt.mock.calls[0]?.[0]).toBe(prompt);
    expect(mocks.insertPrompt.mock.calls[0]?.[2]).toBe(true);
    expect(mocks.clickSend.mock.calls[0]?.[4]).toBe(true);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("retries the same rollover seed after a confirmed pre-send failure", async () => {
    const controller = handoffController();
    mocks.insertPrompt.mockResolvedValueOnce({ ok: false, error: "incomplete insertion" });
    controller.dispatch({ type: "HANDOFF_READY" });
    await flushAsync();
    expect(controller.state.status).toBe("error");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.insertPrompt.mock.calls[1]?.[0]).toBe(mocks.insertPrompt.mock.calls[0]?.[0]);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("does not retry a rollover after uncertain Send delivery", async () => {
    const controller = handoffController();
    mocks.clickSend.mockResolvedValueOnce({ ok: false, error: "confirmation timeout" });
    controller.dispatch({ type: "HANDOFF_READY" });
    await flushAsync();
    expect(controller.state.status).toBe("error");

    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("attaches to a running native reply instead of retrying the initial plan", async () => {
    const controller = makeController({
      ...streamingState(),
      status: "paused",
      initialPlanPending: true,
    });
    watcher().streaming = true;
    controller.dispatch({ type: "USER_RESUME" });
    await flushAsync();
    expect(controller.state.status).toBe("streaming");
    expect(controller.state.initialPlanPending).toBeUndefined();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController pre-submit persistence", () => {
  function startPlanning(controller: Controller): void {
    controller.dispatch({
      type: "USER_START",
      idea: "preserve the submission",
      repoMode: "existing",
      repoName: "owner/project",
    });
  }

  it("does not click Send before the sending checkpoint is stored", async () => {
    let releaseSave!: () => void;
    mocks.saveRun.mockResolvedValueOnce(undefined);
    mocks.saveRun.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    const controller = makeController();
    startPlanning(controller);
    await flushAsync();

    expect(controller.state.status).toBe("sending");
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(watcher().expectReply).not.toHaveBeenCalled();

    releaseSave();
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("restores a reserved queue entry if the final pre-submit save fails", async () => {
    vi.useFakeTimers();
    const controller = makeController(streamingState());
    mocks.saveRun.mockImplementation(async (state: { status: string }) => {
      if (state.status === "sending") throw new Error("storage unavailable");
    });
    controller.dispatch({ type: "USER_QUEUE_NEXT", text: "retain this message" });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE");
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("error");
    expect(controller.state.queuedUserTexts).toEqual(["retain this message"]);
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    controller.dispose();
  });

  it("honors a pause while the submission checkpoint is being saved", async () => {
    let releaseSave!: () => void;
    mocks.saveRun.mockResolvedValueOnce(undefined);
    mocks.saveRun.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );
    const controller = makeController();
    startPlanning(controller);
    await flushAsync();

    controller.dispatch({ type: "USER_PAUSE" });
    releaseSave();
    await flushAsync();

    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("paused");
    controller.dispose();
  });
});

describe("RunController atomic submission checkpoint", () => {
  it("stores the assistant baseline with the first sending snapshot", async () => {
    vi.useFakeTimers();
    const old = { key: "message:old", text: "CHATFREEPT_STATUS: Continue" };
    mocks.lastAssistantMessage.mockReturnValue(old);
    const controller = makeController(streamingState());
    watcher().callbacks.onComplete(old.text);
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    const snapshots = mocks.saveRun.mock.calls.map(([state]) => state);
    const sending = snapshots.filter((state) => state.status === "sending");
    expect(sending).toHaveLength(1);
    expect(sending[0]?.replyBaselineAssistantKey).toBe(old.key);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    const snapshot = sending[0];
    controller.dispose();

    mocks.lastMessageRole.mockReturnValue("assistant");
    const restored = makeController(snapshot);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(restored.state.status).toBe("sending");
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    restored.dispose();
  });
});

describe("RunController queue reload recovery", () => {
  it("recovers a reserved message interrupted before submission without losing its order", async () => {
    vi.useFakeTimers();
    const controller = makeController({
      ...streamingState(),
      status: "inserting",
      pendingQueuedUserText: "first",
      queuedUserTexts: ["second"],
    });

    expect(controller.state.queuedUserTexts).toEqual(["first", "second"]);
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    expect(controller.state.status).toBe("cooldown");
    expect(mocks.clickSend).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(mocks.insertPrompt.mock.calls[0]?.[0]).toContain("first");
    expect(controller.state.queuedUserTexts).toEqual(["second"]);
    controller.dispose();
  });

  it("does not automatically replay a message with an uncertain submission", async () => {
    vi.useFakeTimers();
    const controller = makeController({
      ...streamingState(),
      status: "sending",
      pendingQueuedUserText: "possibly delivered",
    });

    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.pendingQueuedUserText).toBe("possibly delivered");
    controller.dispose();
  });
});

describe("RunController queue delivery identity", () => {
  function uncertainDelivery(): Controller {
    return makeController({
      ...streamingState(),
      status: "sending",
      pendingQueuedUserText: "queued task",
      pendingQueueBaselineUserKey: "turn:previous",
    });
  }

  it("acknowledges exact queued text in a fresh native user turn", () => {
    const controller = uncertainDelivery();
    mocks.lastBoundUserMessage.mockReturnValue({
      key: "turn:new",
      text: buildUserReply("queued task", "owner/project"),
    });
    controller.reconcile();
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    expect(controller.state.pendingQueueBaselineUserKey).toBeUndefined();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("reconciles native delivery before consuming a completed reply", () => {
    const controller = uncertainDelivery();
    mocks.lastBoundUserMessage.mockReturnValue({
      key: "turn:new",
      text: buildUserReply("queued task", "owner/project"),
    });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    expect(controller.state.status).toBe("cooldown");
    controller.dispose();
  });

  it("ignores a delayed Send failure from a previous submission", async () => {
    vi.useFakeTimers();
    let finishSend!: (result: { ok: boolean; error?: string }) => void;
    mocks.clickSend.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = resolve;
        }),
    );
    const controller = makeController(streamingState());
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(2);
    finishSend({ ok: false, error: "old submission" });
    await flushAsync();
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("ignores a late send failure after native queue delivery is verified", async () => {
    vi.useFakeTimers();
    let finishSend!: (result: { ok: boolean; error?: string }) => void;
    mocks.clickSend.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = resolve;
        }),
    );
    mocks.lastBoundUserMessage.mockReturnValue({ key: "turn:previous", text: "prior" });
    const controller = makeController(streamingState());
    controller.dispatch({ type: "USER_QUEUE_NEXT", text: "queued task" });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue");
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    mocks.lastBoundUserMessage.mockReturnValue({
      key: "turn:new",
      text: buildUserReply("queued task", "owner/project"),
    });
    controller.reconcile();
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    finishSend({ ok: false, error: "late timeout" });
    await flushAsync();
    expect(controller.state.errorCode).toBeUndefined();
    expect(watcher().cancelExpectedReply).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("does not acknowledge a prior identical turn or a different new message", () => {
    const controller = uncertainDelivery();
    mocks.lastBoundUserMessage.mockReturnValue({
      key: "turn:previous",
      text: buildUserReply("queued task", "owner/project"),
    });
    controller.reconcile();
    expect(controller.state.pendingQueuedUserText).toBe("queued task");
    mocks.lastBoundUserMessage.mockReturnValue({ key: "turn:new", text: "unrelated" });
    controller.reconcile();
    expect(controller.state.pendingQueuedUserText).toBe("queued task");
    expect(mocks.clickSend).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("RunController sends and continuation controls", () => {
  it("drives a plan prompt through insert and confirmed send", async () => {
    const controller = makeController();

    controller.dispatch({
      type: "USER_START",
      idea: "build a compact extension",
      repoMode: "existing",
      repoName: "owner/freept-test",
    });
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(String(mocks.insertPrompt.mock.calls[0]?.[0])).toContain("build a compact extension");
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(watcher().expectReply).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("turns CONTINUE into one delayed follow-up send", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    expect(controller.state.status).toBe("cooldown");
    expect(controller.state.cooldownUntil).toBe(10_100);

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.autoSends).toBe(1);
    expect(controller.state.status).toBe("streaming");

    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("keeps a pending continuation active when a legacy off event arrives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(15_000);
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: Continue\nV: 1");
    expect(controller.state.status).toBe("cooldown");

    controller.dispatch({ type: "USER_SET_AUTO_CONTINUE", enabled: false });
    expect(controller.state.status).toBe("cooldown");

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("pause and stop suppress a pending automatic send immediately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(16_000);
    const paused = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    expect(paused.state.status).toBe("cooldown");
    paused.dispatch({ type: "USER_PAUSE" });
    expect(paused.state.status).toBe("paused");

    await vi.advanceTimersByTimeAsync(500);
    await flushAsync();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    paused.dispose();

    mocks.insertPrompt.mockClear();
    mocks.clickSend.mockClear();
    const stopped = makeController(streamingState());
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    stopped.dispatch({ type: "USER_STOP" });
    expect(stopped.state.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(500);
    await flushAsync();
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    stopped.dispose();
  });

  it("sends queued user text once before continuous follow-up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(17_000);
    const controller = makeController(streamingState());

    controller.dispatch({ type: "USER_QUEUE_NEXT", text: "Run the accessibility audit next." });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    expect(controller.state.status).toBe("cooldown");

    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    expect(String(mocks.insertPrompt.mock.calls[0]?.[0])).toContain(
      "Run the accessibility audit next.",
    );
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.autoSends).toBe(0);
    expect(controller.state.queuedUserText).toBeUndefined();
    expect(controller.state.queuedUserTexts).toBeUndefined();
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});

describe("RunController queued draft safety", () => {
  it("allows a matching staged continuation to reach the safe insertion path", async () => {
    vi.useFakeTimers();
    mocks.composerIsEmpty.mockReturnValue(false);
    mocks.composerMatchesPrompt.mockReturnValue(true);
    const controller = makeController(streamingState());

    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    await vi.advanceTimersByTimeAsync(100);
    await flushAsync();

    expect(mocks.composerMatchesPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.insertPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.clickSend).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });

  it("cancels a draft wait when the run is paused", async () => {
    vi.useFakeTimers();
    mocks.composerIsEmpty.mockReturnValue(false);
    const controller = makeController(streamingState());
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    await vi.advanceTimersByTimeAsync(100);

    controller.dispatch({ type: "USER_PAUSE" });
    mocks.composerIsEmpty.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);

    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("paused");
    controller.dispose();
  });

  it("does not overwrite a draft that appeared after a message was queued", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(18_000);
    mocks.composerIsEmpty.mockReturnValue(false);
    const controller = makeController(streamingState());

    controller.dispatch({ type: "USER_QUEUE_NEXT", text: "Run the queued check." });
    watcher().callbacks.onComplete("CHATFREEPT_STATUS: CONTINUE\nV: 1");
    expect(controller.state.status).toBe("cooldown");

    await vi.advanceTimersByTimeAsync(15_100);
    await flushAsync();

    expect(mocks.composerIsEmpty).toHaveBeenCalledTimes(4);
    expect(mocks.insertPrompt).not.toHaveBeenCalled();
    expect(mocks.clickSend).not.toHaveBeenCalled();
    expect(controller.state.status).toBe("error");
    expect(controller.state.errorCode).toBe("composer-insert-failed");
    expect(controller.state.queuedUserTexts).toEqual(["Run the queued check."]);
    expect(controller.state.pendingQueuedUserText).toBeUndefined();
    controller.dispose();
  });
});

describe("RunController native composer access", () => {
  it("unlocks the native composer before health checks and re-locks after send", async () => {
    const trace: string[] = [];
    const controller = makeAccessTraceController(trace);

    controller.dispatch({
      type: "USER_START",
      idea: "build it",
      repoMode: "existing",
      repoName: "owner/project",
    });
    await flushAsync();

    expect(trace).toEqual(["unlock", "health", "insert", "send", "lock"]);
    expect(controller.state.status).toBe("streaming");
    controller.dispose();
  });
});
