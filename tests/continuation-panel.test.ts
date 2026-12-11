import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRunState, reduce } from "../src/common/state-machine";
import { DEFAULT_SETTINGS } from "../src/common/types";
import { Panel, type PanelHooks } from "../src/content/ui/panel";
import { installChromeMock } from "./chrome-mock";

let controls: HTMLElement;
let panel: Panel | undefined;

function fixture(): void {
  document.body.innerHTML = `
    <div id="thread-bottom">
      <div data-prompt-textarea-header></div>
      <form data-type="unified-composer">
        <div data-composer-attachments></div>
        <div data-composer-surface="true">
          <div id="prompt-textarea" contenteditable="true"></div>
        </div>
      </form>
    </div>
  `;
}

function makePanel(onEvent: PanelHooks["onEvent"] = vi.fn<PanelHooks["onEvent"]>()): {
  panel: Panel;
  onEvent: PanelHooks["onEvent"];
} {
  const hooks: PanelHooks = {
    onEvent,
    getHandoffPrompt: vi.fn(() => "handoff"),
  };
  panel = new Panel(hooks);
  controls = document.getElementById("cfpt-overlay-root")!;
  return { panel, onEvent };
}

beforeEach(() => {
  const stores = installChromeMock();
  stores.local["cfpt:onboarding:v1"] = { setupShown: true };
  fixture();
});

afterEach(() => {
  panel?.dispose();
  panel = undefined;
});

describe("panel continuation controls", () => {
  it("shows continuous mode without an off toggle", () => {
    const { panel: current, onEvent } = makePanel();
    current.render({ ...newRunState("c1", 1), phase: "planning", status: "streaming" });

    expect(controls.textContent).toContain("Continuous mode");
    expect(
      controls.querySelector('[title="Chat FreePT keeps the project moving automatically"]'),
    ).not.toBeNull();
    expect(controls.querySelector('[data-action="auto-continue"]')).toBeNull();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("queues text from the native chat editor without a secondary textarea", () => {
    const { panel: current, onEvent } = makePanel();
    current.render({ ...newRunState("c1", 1), phase: "developing", status: "streaming" });

    expect(controls.querySelector('[data-ref="queue-next"]')).toBeNull();
    const editor = document.getElementById("prompt-textarea")!;
    editor.textContent = "  Run the accessibility checks next.  ";
    controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')?.click();

    expect(onEvent).toHaveBeenCalledWith({
      type: "USER_QUEUE_NEXT",
      text: "Run the accessibility checks next.",
      nativeDraft: true,
    });
  });
});

describe("panel durable queue acceptance", () => {
  function queueDraft(onEvent: PanelHooks["onEvent"]): HTMLElement {
    const { panel: current } = makePanel(onEvent);
    current.render({ ...newRunState("c1", 1), phase: "developing", status: "streaming" });
    const input = document.getElementById("prompt-textarea")!;
    input.textContent = "retain this draft";
    return input;
  }

  it("keeps the draft until durable acceptance and prevents duplicate saves", async () => {
    let resolveSave!: (saved: boolean) => void;
    const onEvent = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const input = queueDraft(onEvent);
    const button = controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')!;
    button.click();
    button.click();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(input.textContent).toBe("retain this draft");
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => {
        input.textContent = "";
        return true;
      }),
    });
    try {
      resolveSave(true);
      await Promise.resolve();
      expect(input.textContent).toBe("");
      expect(onEvent).toHaveBeenCalledWith({
        type: "USER_QUEUE_DRAFT_CLEARED",
        text: "retain this draft",
      });
    } finally {
      if (original) Object.defineProperty(document, "execCommand", original);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("preserves the draft if storage does not confirm acceptance", async () => {
    const input = queueDraft(vi.fn().mockResolvedValue(false));
    controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')?.click();
    await Promise.resolve();
    expect(input.textContent).toBe("retain this draft");
    expect(controls.textContent).toContain("Save not confirmed");
  });

  it("rejects attachment-bearing drafts without enqueueing or clearing them", () => {
    const onEvent = vi.fn();
    const input = queueDraft(onEvent);
    document.querySelector("[data-composer-attachments]")!.append(document.createElement("span"));
    controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')?.click();
    expect(onEvent).not.toHaveBeenCalled();
    expect(input.textContent).toBe("retain this draft");
  });

  it("retries the durable receipt without duplicating the retained draft", async () => {
    let state = { ...newRunState("c1", 1), phase: "developing" as const };
    const onEvent = vi.fn<PanelHooks["onEvent"]>(async (event) => {
      const result = reduce(state, event, DEFAULT_SETTINGS);
      state = { ...result.state, phase: "developing" };
      return true;
    });
    const input = queueDraft(onEvent);
    const button = controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')!;
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    try {
      button.click();
      await Promise.resolve();
      button.click();
      await Promise.resolve();
      expect(state.queuedUserTexts).toEqual(["retain this draft"]);
      expect(input.textContent).toBe("retain this draft");
      input.textContent = "a different draft";
      button.click();
      await Promise.resolve();
      expect(state.queuedUserTexts).toEqual(["retain this draft", "a different draft"]);
    } finally {
      if (original) Object.defineProperty(document, "execCommand", original);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("preserves the native draft if a save completes after a run reset", async () => {
    let resolveSave!: (saved: boolean) => void;
    const onEvent = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const input = queueDraft(onEvent);
    controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')?.click();
    panel!.render(newRunState("c1", 2));
    resolveSave(true);
    await Promise.resolve();
    expect(input.textContent).toBe("retain this draft");
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("preserves newer edits while a save is pending", async () => {
    const input = queueDraft(vi.fn().mockResolvedValue(true));
    controls.querySelector<HTMLButtonElement>('[data-action="savequeue"]')?.click();
    input.textContent = "a newer draft";
    await Promise.resolve();
    expect(input.textContent).toBe("a newer draft");
  });
});

describe("panel Ultra Code queue and checkpoint", () => {
  it("renders ordered queue controls and dispatches reorder/remove/clear", () => {
    const { panel: current, onEvent } = makePanel();
    const state = {
      ...newRunState("c1", 1),
      phase: "planning" as const,
      status: "cooldown" as const,
      queuedUserTexts: ["Check the release artifact.", "Verify the package."],
    };

    current.render(state);
    expect(controls.textContent).toContain("Message queue · 2");
    expect(controls.textContent).toContain("Check the release artifact.");
    expect(controls.textContent).toContain("Verify the package.");

    controls
      .querySelector<HTMLButtonElement>('[data-action="queue-down"][data-index="0"]')
      ?.click();
    expect(onEvent).toHaveBeenCalledWith({
      type: "USER_MOVE_QUEUE",
      index: 0,
      direction: 1,
    });

    controls
      .querySelector<HTMLButtonElement>('[data-action="queue-remove"][data-index="1"]')
      ?.click();
    expect(onEvent).toHaveBeenCalledWith({ type: "USER_REMOVE_QUEUE", index: 1 });

    controls.querySelector<HTMLButtonElement>('[data-action="clearqueue"]')?.click();
    expect(onEvent).toHaveBeenCalledWith({ type: "USER_CLEAR_QUEUE" });
  });

  it("exposes delivery resolution only for an inactive reservation", () => {
    const { panel: current, onEvent } = makePanel();
    const state = {
      ...newRunState("c1", 1),
      phase: "developing" as const,
      pendingQueuedUserText: "Check delivery",
    };
    current.render({ ...state, status: "sending" });
    expect(controls.querySelector('[data-action="queue-retry"]')).toBeNull();
    current.render({ ...state, status: "error" });
    controls.querySelector<HTMLButtonElement>('[data-action="queue-delivered"]')?.click();
    expect(onEvent).toHaveBeenCalledWith({ type: "USER_RESOLVE_QUEUE", delivered: true });
    controls.querySelector<HTMLButtonElement>('[data-action="queue-retry"]')?.click();
    expect(onEvent).toHaveBeenCalledWith({ type: "USER_RESOLVE_QUEUE", delivered: false });
  });

  it("shows the durable Ultra Code checkpoint", () => {
    const { panel: current } = makePanel();
    current.render({
      ...newRunState("c1", 1),
      repo: "owner/project",
      phase: "developing",
      status: "streaming",
      queuedUserTexts: ["one", "two"],
      lastLifecycleSignal: "generation-start",
      lastMarker: {
        status: "CONTINUE",
        version: 1,
        raw: "CONTINUE",
        item: "3/7 — tests",
        url: "https://github.com/owner/project/pull/42",
      },
    });

    expect(controls.textContent).toContain("Ultra Code checkpoint");
    expect(controls.textContent).toContain("owner/project");
    expect(controls.textContent).toContain("3/7 — tests");
    expect(controls.textContent).toContain("Marker: Continue");
    expect(controls.textContent).toContain("Queue: 2");
    expect(controls.textContent).toContain("Generation started");
    expect(controls.innerHTML).toContain("https://github.com/owner/project/pull/42");
  });
});

describe("panel checkpoint language and terminal states", () => {
  it("renders protocol status updates as normal language", () => {
    const { panel: current } = makePanel();
    current.render({
      ...newRunState("c1", 1),
      repo: "owner/project",
      repoName: "owner/project",
      repoMode: "existing",
      phase: "plan_ready",
      status: "awaiting_user",
      lastLifecycleSignal: "generation-interrupted",
      lastMarker: {
        status: "NEEDS_INPUT",
        version: 1,
        raw: "NEEDS_INPUT",
      },
    });

    expect(controls.textContent).toContain("Plan ready");
    expect(controls.textContent).toContain("Marker: Needs input");
    expect(controls.textContent).toContain("Last lifecycle: Generation interrupted");
    expect(controls.textContent).not.toContain("plan_ready");
    expect(controls.textContent).not.toContain("NEEDS_INPUT");
    expect(controls.textContent).not.toContain("generation-interrupted");
  });

  it("renders testing as an intentional human checkpoint", () => {
    const { panel: current } = makePanel();
    current.render({
      ...newRunState("c1", 1),
      repo: "owner/project",
      repoName: "owner/project",
      phase: "testing",
      status: "awaiting_user",
      lastMarker: { status: "TESTING", version: 1, raw: "Testing" },
      pauseReason: "Please verify the extension in Chrome.",
    });

    expect(controls.textContent).toContain("Ready for testing");
    expect(controls.textContent).toContain("Please verify the extension in Chrome.");
    expect(controls.querySelector('[data-ref="reply"]')).toBeNull();
    controls.querySelector<HTMLButtonElement>('[data-action="reply"]')?.click();
    expect(document.activeElement).toBe(document.getElementById("prompt-textarea"));
    expect(controls.dataset["expanded"]).toBe("false");
    expect(controls.textContent).not.toContain("TESTING");
  });

  it("dispatches New project through the machine event channel", () => {
    const { panel: current, onEvent } = makePanel();
    current.render({
      ...newRunState("c1", 1),
      phase: "complete",
      status: "complete",
    });

    controls.querySelector<HTMLButtonElement>('[data-action="newproject"]')?.click();
    expect(onEvent).toHaveBeenCalledWith({ type: "USER_NEW_PROJECT" });
  });

  it("does not expose queue controls outside planning or development", () => {
    const { panel: current } = makePanel();
    current.render(newRunState("c1", 1));

    expect(controls.textContent).toContain("Continuous mode");
    expect(controls.querySelector('[data-action="auto-continue"]')).toBeNull();
    expect(controls.querySelector('[data-action="showqueue"]')).toBeNull();
  });
});
