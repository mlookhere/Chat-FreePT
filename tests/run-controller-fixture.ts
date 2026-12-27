import { afterEach, beforeEach, vi } from "vitest";
import { installChromeMock } from "./chrome-mock";

const mocks = vi.hoisted(() => ({
  insertPrompt: vi.fn(),
  captureNativeDraft: vi.fn(),
  clearNativeDraft: vi.fn(),
  clickSend: vi.fn(),
  composerIsEmpty: vi.fn(),
  composerMatchesPrompt: vi.fn(),
  healthCheck: vi.fn(),
  queryGuideTarget: vi.fn(),
  scanPageSignals: vi.fn(),
  completedCheckpoint: vi.fn(),
  latestRepository: vi.fn(),
  lastAssistantMessage: vi.fn(),
  lastBoundUserMessage: vi.fn(),
  lastUserMessageText: vi.fn(),
  lastMessageRole: vi.fn(),
  toolCallIndicatorVisible: vi.fn(),
  saveRun: vi.fn(),
  chatStateListeners: [] as Array<
    (event: {
      version: number;
      event:
        | "generation-start"
        | "generation-complete"
        | "generation-unconfirmed"
        | "generation-interrupted"
        | "generation-aborted"
        | "stream-status";
      requestId?: string;
      conversationId?: string;
      generationRequestId?: string | null;
      marker?: { status: string; version: number; text: string } | null;
      status?: string;
      reason?: string;
    }) => void
  >,
  watchers: [] as Array<{
    callbacks: {
      onStart: () => void;
      onComplete: (text: string) => void;
      onStuck: () => void;
    };
    streaming: boolean;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    expectReply: ReturnType<typeof vi.fn>;
    cancelExpectedReply: ReturnType<typeof vi.fn>;
    recoverFromWake: ReturnType<typeof vi.fn>;
    isStreaming: () => boolean;
  }>,
}));

vi.mock("../src/content/chat-state", () => ({
  subscribeChatState: (listener: (typeof mocks.chatStateListeners)[number]) => {
    mocks.chatStateListeners.push(listener);
    return () => {
      const index = mocks.chatStateListeners.indexOf(listener);
      if (index >= 0) mocks.chatStateListeners.splice(index, 1);
    };
  },
}));

vi.mock("../src/content/composer", () => ({
  insertPrompt: mocks.insertPrompt,
  captureNativeDraft: mocks.captureNativeDraft,
  clearNativeDraft: mocks.clearNativeDraft,
  clickSend: mocks.clickSend,
  composerIsEmpty: mocks.composerIsEmpty,
  composerMatchesPrompt: mocks.composerMatchesPrompt,
}));

vi.mock("../src/content/selectors", () => ({
  healthCheck: mocks.healthCheck,
  queryGuideTarget: mocks.queryGuideTarget,
}));

vi.mock("../src/content/page-signals", () => ({
  scanPageSignals: mocks.scanPageSignals,
}));

vi.mock("../src/common/storage", () => ({
  saveRun: mocks.saveRun,
}));

vi.mock("../src/content/transcript", () => ({
  completedCheckpoint: mocks.completedCheckpoint,
  latestRepository: mocks.latestRepository,
  lastAssistantMessage: mocks.lastAssistantMessage,
  lastBoundUserMessage: mocks.lastBoundUserMessage,
  lastMessageRole: mocks.lastMessageRole,
  lastUserMessageText: mocks.lastUserMessageText,
  toolCallIndicatorVisible: mocks.toolCallIndicatorVisible,
}));

vi.mock("../src/content/stream-watch", () => ({
  StreamWatcher: class {
    readonly callbacks: (typeof mocks.watchers)[number]["callbacks"];
    streaming = false;
    start = vi.fn();
    stop = vi.fn();
    expectReply = vi.fn();
    cancelExpectedReply = vi.fn();
    recoverFromWake = vi.fn();

    constructor(callbacks: (typeof mocks.watchers)[number]["callbacks"]) {
      this.callbacks = callbacks;
      mocks.watchers.push(this);
    }

    isStreaming(): boolean {
      return this.streaming;
    }
  },
}));

installChromeMock();
const { RunController } = await import("../src/content/run-controller");
const { newRunState, reduce } = await import("../src/common/state-machine");
const { DEFAULT_SETTINGS } = await import("../src/common/types");
const { buildUserReply } = await import("../src/common/prompts");

type Controller = InstanceType<typeof RunController>;
type Settings = typeof DEFAULT_SETTINGS;

const settings: Settings = {
  ...DEFAULT_SETTINGS,
  sendDelayMs: 100,
  quietMs: 50,
  toolQuietMs: 100,
};

function streamingState(): ReturnType<typeof newRunState> {
  let state = newRunState("c1", Date.now());
  state = reduce(
    state,
    { type: "USER_START", idea: "build it", repoMode: "existing", repoName: "owner/project" },
    settings,
  ).state;
  state = reduce(state, { type: "INSERT_OK" }, settings).state;
  return reduce(state, { type: "SEND_OK" }, settings).state;
}

function makeController(initial = newRunState("c1", Date.now())): Controller {
  return new RunController(initial, settings, {
    onChange: vi.fn(),
    onShowCompletion: vi.fn(),
  });
}

function makeAccessTraceController(trace: string[]): Controller {
  mocks.healthCheck.mockImplementation(() => {
    trace.push("health");
    return { missing: [], degraded: [] };
  });
  mocks.insertPrompt.mockImplementation(async () => {
    trace.push("insert");
    return { ok: true, strategy: "test" };
  });
  mocks.clickSend.mockImplementation(async () => {
    trace.push("send");
    return { ok: true };
  });
  return new RunController(newRunState("c1", Date.now()), settings, {
    onChange: vi.fn(),
    onShowCompletion: vi.fn(),
    withComposerAccess: async (task) => {
      trace.push("unlock");
      try {
        await task();
      } finally {
        trace.push("lock");
      }
    },
  });
}

function emitChatState(event: Parameters<(typeof mocks.chatStateListeners)[number]>[0]): void {
  for (const listener of [...mocks.chatStateListeners]) listener(event);
}

function watcher(): (typeof mocks.watchers)[number] {
  const current = mocks.watchers.at(-1);
  if (!current) throw new Error("watcher was not constructed");
  return current;
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

beforeEach(() => {
  installChromeMock();
  mocks.insertPrompt.mockReset().mockResolvedValue({ ok: true, strategy: "test" });
  mocks.captureNativeDraft.mockReset().mockReturnValue(null);
  mocks.clearNativeDraft.mockReset().mockReturnValue(true);
  mocks.clickSend.mockReset().mockResolvedValue({ ok: true });
  mocks.composerIsEmpty.mockReset().mockReturnValue(true);
  mocks.composerMatchesPrompt.mockReset().mockReturnValue(false);
  mocks.healthCheck.mockReset().mockReturnValue({ missing: [], degraded: [] });
  mocks.queryGuideTarget.mockReset().mockReturnValue(null);
  mocks.scanPageSignals.mockReset().mockReturnValue(null);
  mocks.completedCheckpoint.mockReset().mockReturnValue(null);
  mocks.latestRepository.mockReset().mockReturnValue(null);
  mocks.lastAssistantMessage.mockReset().mockReturnValue(null);
  mocks.lastBoundUserMessage.mockReset().mockReturnValue(null);
  mocks.lastUserMessageText.mockReset().mockReturnValue(null);
  mocks.lastMessageRole.mockReset().mockReturnValue(null);
  mocks.toolCallIndicatorVisible.mockReset().mockReturnValue(false);
  mocks.saveRun.mockReset().mockResolvedValue(undefined);
  mocks.watchers.length = 0;
  mocks.chatStateListeners.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

export {
  buildUserReply,
  emitChatState,
  flushAsync,
  makeAccessTraceController,
  makeController,
  mocks,
  newRunState,
  reduce,
  RunController,
  settings,
  streamingState,
  watcher,
};
export type { Controller };
