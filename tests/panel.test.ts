import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRunState } from "../src/common/state-machine";
import { Panel, type PanelHooks } from "../src/content/ui/panel";
import { PANEL_CSS } from "../src/content/ui/styles";
import { installChromeMock } from "./chrome-mock";

const panels: Panel[] = [];
const shadows: ShadowRoot[] = [];
let stores: ReturnType<typeof installChromeMock>;
let attachShadowSpy: ReturnType<typeof vi.spyOn>;

function fixture(): void {
  document.body.innerHTML = `
    <main id="main">
      <div id="thread">
        <div id="thread-bottom">
          <div data-prompt-textarea-header></div>
          <form data-chatgpt-composer data-composer-placement="home">
            <div class="composer-mode-surface">
              <div class="relative">
                <div data-composer-body style="border-radius: 26px; pointer-events: auto">
                  <div data-composer-footer>
                    <div class="left-controls">
                      <button data-testid="composer-plus-btn" aria-label="Add files">+</button>
                    </div>
                  </div>
                  <div data-composer-input>
                    <div id="prompt-textarea" class="ProseMirror" role="textbox" contenteditable="true"></div>
                  </div>
                  <button id="composer-submit-button" type="submit" aria-label="Send prompt"></button>
                </div>
              </div>
            </div>
          </form>
        </div>
      </div>
    </main>`;
}

function makePanel(overrides: Partial<PanelHooks> = {}): Panel {
  const hooks: PanelHooks = {
    onEvent: vi.fn(),
    getHandoffPrompt: vi.fn(() => "handoff"),
    ...overrides,
  };
  const panel = new Panel(hooks);
  panels.push(panel);
  return panel;
}

function host(): HTMLElement {
  const element = document.getElementById("cfpt-root");
  if (!element) throw new Error("Chat FreePT launcher host missing");
  return element;
}

function overlayHost(): HTMLElement {
  const element = document.getElementById("cfpt-overlay-root");
  if (!element) throw new Error("Chat FreePT overlay host missing");
  return element;
}

function launcherShadow(): ShadowRoot {
  for (const root of shadows) {
    if (root.querySelector(".cfpt-launcher")) return root;
  }
  throw new Error("Chat FreePT launcher shadow missing");
}

function launcherButton(): HTMLButtonElement {
  const button = launcherShadow().querySelector<HTMLButtonElement>(".cfpt-launcher");
  if (!button) throw new Error("Chat FreePT launcher button missing");
  return button;
}

function nativeSurface(): HTMLElement {
  const surface = document.querySelector<HTMLElement>("[data-composer-body]");
  if (!surface) throw new Error("native composer surface missing");
  return surface;
}

function nativeForm(): HTMLFormElement {
  const form = document.querySelector<HTMLFormElement>("form[data-chatgpt-composer]");
  if (!form) throw new Error("native composer form missing");
  return form;
}

function nativeComposer(): HTMLElement {
  const composer = document.getElementById("prompt-textarea");
  if (!composer) throw new Error("native composer input missing");
  return composer;
}

function onboardingDone(): void {
  stores.local["cfpt:onboarding:v1"] = { setupShown: true };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  stores = installChromeMock();
  fixture();
  shadows.splice(0);
  const original = HTMLElement.prototype.attachShadow;
  attachShadowSpy = vi.spyOn(HTMLElement.prototype, "attachShadow").mockImplementation(function (
    this: HTMLElement,
    init: ShadowRootInit,
  ) {
    const root = original.call(this, init);
    shadows.push(root);
    return root;
  });
});

afterEach(() => {
  panels.splice(0).forEach((panel) => panel.dispose());
  attachShadowSpy.mockRestore();
  shadows.splice(0);
});

describe("native composer launcher placement", () => {
  it("mounts immediately to the right of ChatGPT's + button", () => {
    onboardingDone();
    makePanel();
    const plus = document.querySelector('[data-testid="composer-plus-btn"]');

    expect(plus?.nextElementSibling).toBe(host());
    expect(host().parentElement).toBe(plus?.parentElement);
    expect(host().dataset["fallback"]).toBe("false");
    expect(document.querySelectorAll("#cfpt-root")).toHaveLength(1);
  });

  it("owns a Chat FreePT tooltip instead of using a browser-native title", () => {
    onboardingDone();
    makePanel().render(newRunState("conversation-1", 1));
    const button = launcherButton();
    const tooltip = launcherShadow().querySelector<HTMLElement>(".cfpt-launcher-tooltip");

    expect(button.hasAttribute("title")).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBe("cfpt-launcher-tooltip");
    expect(tooltip?.getAttribute("role")).toBe("tooltip");
    expect(tooltip?.textContent).toBe("Chat FreePT");
    expect(PANEL_CSS).toContain(".cfpt-launcher:hover + .cfpt-launcher-tooltip");
    expect(PANEL_CSS).toContain("border-radius: 8px");
    expect(PANEL_CSS).toContain("pointer-events: none");
  });

  it("mounts the controls alongside the native form, outside its event boundary", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));

    expect(nativeForm().nextElementSibling).toBe(overlayHost());
    expect(overlayHost().parentElement).toBe(nativeForm().parentElement);
    expect(nativeForm().contains(overlayHost())).toBe(false);
    expect(host().dataset["cfptLauncher"]).toBe("airplane");
  });

  it("re-homes the same launcher beside a replacement + button", async () => {
    onboardingDone();
    makePanel();
    const replacement = document.createElement("div");
    replacement.setAttribute("data-composer-body", "");
    replacement.innerHTML = `
      <div data-composer-footer>
        <div class="left-controls"><button data-testid="composer-plus-btn" aria-label="Add files">+</button></div>
      </div>
      <div data-composer-input><div id="prompt-textarea" role="textbox" contenteditable="true"></div></div>`;
    nativeSurface().replaceWith(replacement);
    await settle();

    const plus = replacement.querySelector('[data-testid="composer-plus-btn"]');
    expect(plus?.nextElementSibling).toBe(host());
    expect(nativeForm().nextElementSibling).toBe(overlayHost());
    expect(document.querySelectorAll("#cfpt-root")).toHaveLength(1);
    expect(document.querySelectorAll("#cfpt-overlay-root")).toHaveLength(1);
  });

  it("does not remount disposed controls after native DOM changes", async () => {
    onboardingDone();
    const panel = makePanel();
    nativeSurface().appendChild(document.createElement("div"));
    await Promise.resolve();
    panel.dispose();
    await settle();

    expect(document.getElementById("cfpt-root")).toBeNull();
    expect(document.getElementById("cfpt-overlay-root")).toBeNull();
  });

  it("disposes stale controls if onboarding storage is invalidated", async () => {
    const onContextInvalidated = vi.fn();
    vi.spyOn(chrome.storage.local, "get").mockRejectedValue(
      new Error("Extension context invalidated."),
    );
    const panel = makePanel({ onContextInvalidated });
    await settle();

    expect(onContextInvalidated).toHaveBeenCalledTimes(1);
    expect(document.getElementById("cfpt-root")).toBeNull();
    expect(document.getElementById("cfpt-overlay-root")).toBeNull();
    panel.toggle(true);
    expect(document.getElementById("cfpt-root")).toBeNull();
    vi.restoreAllMocks();
  });

  it("uses inline composer styles rather than a viewport overlay", () => {
    expect(PANEL_CSS).toContain(".cfpt-takeover-backdrop");
    expect(PANEL_CSS).toContain('data-cfpt-host="overlay"][data-expanded="true"]');
    expect(PANEL_CSS).toContain('data-cfpt-host="launcher"');
    expect(PANEL_CSS).toContain("position: relative");
    expect(PANEL_CSS).toContain("--color-text-composer-reference");
    expect(PANEL_CSS).toContain("--color-border-strong");
    expect(PANEL_CSS).toContain("--cfpt-field-surface");
    expect(PANEL_CSS).not.toContain("position: fixed");
    expect(PANEL_CSS).not.toContain(".cfpt-dock");
  });

  it("mirrors the active ChatGPT composer theme and selected accent", () => {
    onboardingDone();
    nativeSurface().style.setProperty("--composer-surface-primary", "rgb(20, 21, 22)");
    nativeSurface().style.setProperty("--composer-surface-secondary", "rgb(35, 36, 37)");
    nativeSurface().style.setProperty("--theme-submit-btn-bg", "rgb(126, 74, 214)");
    nativeSurface().style.setProperty("--text-primary", "rgb(241, 242, 243)");
    nativeSurface().style.setProperty("--text-secondary", "rgb(170, 171, 172)");
    nativeSurface().style.setProperty("--border-light", "rgb(70, 71, 72)");
    makePanel();

    expect(overlayHost().style.getPropertyValue("--cfpt-native-surface")).toBe("rgb(20, 21, 22)");
    expect(overlayHost().style.getPropertyValue("--cfpt-field-surface")).toBe("rgb(35, 36, 37)");
    expect(overlayHost().style.getPropertyValue("--cfpt-accent")).toBe("rgb(126, 74, 214)");
    expect(overlayHost().style.getPropertyValue("--cfpt-native-text")).toBe("rgb(241, 242, 243)");
    expect(PANEL_CSS).toContain("--theme-submit-btn-bg");
    expect(PANEL_CSS).toContain("--composer-surface-primary");
    expect(PANEL_CSS).toContain("font-family: inherit");
  });
});

describe("native companion lifecycle", () => {
  it("keeps the same native composer editable and focused when controls expand", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    const editor = nativeComposer();
    editor.textContent = "My native draft";
    editor.focus();
    const before = nativeSurface().getAttribute("style");

    panel.toggle(true);
    expect(overlayHost().dataset["expanded"]).toBe("true");
    expect(host().dataset["expanded"]).toBe("true");
    expect(nativeComposer()).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(editor.getAttribute("contenteditable")).toBe("true");
    expect(editor.textContent).toBe("My native draft");
    expect(nativeSurface().inert).toBeFalsy();
    expect(nativeSurface().getAttribute("style")).toBe(before);

    panel.toggle(false);
    expect(document.activeElement).toBe(editor);
    expect(nativeSurface().getAttribute("style")).toBe(before);
    expect(nativeForm().dataset["cfptTakeover"]).toBeUndefined();
  });

  it("restores pre-existing native inline styles exactly", () => {
    onboardingDone();
    nativeSurface().style.position = "relative";
    nativeSurface().style.opacity = "0.8";
    nativeSurface().style.pointerEvents = "auto";
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));

    panel.toggle(true);
    panel.toggle(false);

    expect(nativeSurface().style.position).toBe("relative");
    expect(nativeSurface().style.opacity).toBe("0.8");
    expect(nativeSurface().style.pointerEvents).toBe("auto");
  });

  it("does not leak launcher events into ChatGPT composer controls", () => {
    onboardingDone();
    makePanel().render(newRunState("conversation-1", 1));
    const nativeHandler = vi.fn();
    host().parentElement?.addEventListener("pointerover", nativeHandler);
    host().parentElement?.addEventListener("mouseover", nativeHandler);
    host().parentElement?.addEventListener("pointerdown", nativeHandler);
    host().parentElement?.addEventListener("mousedown", nativeHandler);
    host().parentElement?.addEventListener("click", nativeHandler);

    launcherButton().dispatchEvent(new Event("pointerover", { bubbles: true, composed: true }));
    launcherButton().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, composed: true }));
    launcherButton().dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    launcherButton().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true }));
    launcherButton().dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));

    expect(nativeHandler).not.toHaveBeenCalled();
  });

  it("does not surface a transient missing-composer warning until a real insert error exists", () => {
    onboardingDone();
    const panel = makePanel();
    nativeComposer().remove();
    panel.render({
      ...newRunState("conversation-1", 1),
      phase: "developing",
      status: "streaming",
    });
    panel.toggle(true);

    expect(overlayHost().textContent).not.toContain("page structure changed");

    panel.render({
      ...newRunState("conversation-1", 1),
      phase: "developing",
      status: "error",
      errorCode: "composer-insert-failed",
      pauseReason: "Could not write into the composer",
    });
    expect(overlayHost().textContent).toContain("page structure changed");
  });
});

describe("integrated composer interaction", () => {
  it("restores the native composer from the integrated close control", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);

    overlayHost().querySelector<HTMLButtonElement>('[data-action="close"]')?.click();
    expect(host().dataset["expanded"]).toBe("false");
    expect(overlayHost().dataset["expanded"]).toBe("false");
    expect(nativeSurface().style.pointerEvents).toBe("auto");
  });

  it("closes on Escape", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);

    const body = overlayHost().querySelector<HTMLElement>(".cfpt-body");
    body?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(host().dataset["expanded"]).toBe("false");
  });

  it("keeps project input nodes stable through draft updates and clipboard events", () => {
    onboardingDone();
    const state = newRunState("conversation-1", 1);
    const panel = makePanel();
    panel.render(state);
    panel.toggle(true);
    const field = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]')!;
    const nativeHandler = vi.fn();
    for (const type of ["keydown", "beforeinput", "paste", "copy", "cut"]) {
      nativeForm().addEventListener(type, nativeHandler, true);
    }
    field.focus();
    field.value = "owner/project";
    field.setSelectionRange(3, 7);
    panel.render({ ...state, repoName: field.value });
    expect(overlayHost().querySelector('[data-ref="reponame"]')).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(3);
    expect(field.selectionEnd).toBe(7);
    for (const type of ["keydown", "beforeinput", "paste", "copy", "cut"]) {
      const event = new Event(type, { bubbles: true, composed: true, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(nativeHandler).not.toHaveBeenCalled();
    expect(nativeComposer().getAttribute("contenteditable")).toBe("true");
  });
});

describe("shared composer focus and clipboard", () => {
  it("exposes actual editable targets to document-level shortcuts", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    const field = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]')!;
    const seen: EventTarget[] = [];
    const capture = (event: Event): void => {
      if (event.target) seen.push(event.target);
    };
    document.addEventListener("keydown", capture, true);
    try {
      field.focus();
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
      expect(document.activeElement).toBe(field);
      expect(seen).toEqual([field]);
      expect(nativeComposer().textContent).toBe("");
    } finally {
      document.removeEventListener("keydown", capture, true);
    }
  });

  it("keeps the original native editor and attachment menu in the shared workspace", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    const plus = nativeForm().querySelector<HTMLButtonElement>(
      '[data-testid="composer-plus-btn"]',
    )!;
    const click = vi.fn();
    plus.addEventListener("click", click);
    plus.click();
    expect(click).toHaveBeenCalledTimes(1);
    nativeComposer().focus();
    expect(document.activeElement).toBe(nativeComposer());
  });

  it("leaves native paste events and the native draft under ChatGPT control", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    const editor = nativeComposer();
    const nativePaste = vi.fn();
    editor.addEventListener("paste", nativePaste);
    editor.focus();

    const paste = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    editor.dispatchEvent(paste);

    expect(nativePaste).toHaveBeenCalledTimes(1);
    expect(paste.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("keeps native controls usable during automation and after a rejected task", async () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    const editor = nativeComposer();

    await panel.withNativeComposerAccess(async () => {
      expect(nativeSurface().inert).toBeFalsy();
      expect(editor.getAttribute("contenteditable")).toBe("true");
      editor.focus();
    });
    expect(document.activeElement).toBe(editor);

    await expect(
      panel.withNativeComposerAccess(async () => {
        throw new Error("automation failed");
      }),
    ).rejects.toThrow("automation failed");
    expect(nativeSurface().inert).toBeFalsy();
    expect(editor.getAttribute("contenteditable")).toBe("true");
    expect(document.activeElement).toBe(editor);
  });
});

describe("persisted conversation context", () => {
  it("preserves editable project briefs and repository drafts", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);

    const repo = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]');
    if (!repo) throw new Error("repository setup input missing");
    expect(overlayHost().querySelector('[data-ref="idea"]')).not.toBeNull();
    repo.focus();
    repo.value = "owner/persisted";
    repo.dispatchEvent(new Event("input", { bubbles: true, composed: true }));

    expect(onEvent).toHaveBeenLastCalledWith({
      type: "USER_UPDATE_DRAFT",
      repoName: "owner/persisted",
      idea: "",
    });

    const restored = {
      ...newRunState("conversation-1", 2),
      repoName: "owner/persisted",
      idea: "keep this project idea",
    };
    panel.render(restored);
    const restoredRepo = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]');
    expect(restoredRepo?.value).toBe("owner/persisted");
    expect(overlayHost().querySelector<HTMLTextAreaElement>('[data-ref="idea"]')?.value).toBe(
      "keep this project idea",
    );
  });

  it("shows the latest user message and the complete queued message list", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render({
      ...newRunState("conversation-1", 1),
      phase: "plan_ready",
      status: "awaiting_user",
      repo: "owner/project",
      repoName: "owner/project",
      lastUserText: "Use the existing repo and keep the current architecture.",
      queuedUserTexts: ["first queued request", "second queued request", "third queued request"],
    });
    panel.toggle(true);

    expect(overlayHost().textContent).toContain("Last user message");
    expect(overlayHost().textContent).toContain(
      "Use the existing repo and keep the current architecture.",
    );
    expect(overlayHost().querySelectorAll('[data-ref="queue-item"]')).toHaveLength(3);
    expect(overlayHost().textContent).toContain("first queued request");
    expect(overlayHost().textContent).toContain("second queued request");
    expect(overlayHost().textContent).toContain("third queued request");
  });
});

describe("native project initiation", () => {
  it("starts planning from native Send with a selected repository", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render({ ...newRunState("conversation-1", 1), repoName: "owner/project" });
    nativeComposer().textContent = "Build from chat";
    const send = document.getElementById("composer-submit-button")!;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    send.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onEvent).toHaveBeenCalledWith(
      {
        type: "USER_START",
        idea: "Build from chat",
        repoMode: "existing",
        repoName: "owner/project",
      },
      expect.objectContaining({ text: "Build from chat" }),
    );
  });

  it("starts planning from an editable panel brief", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render({ ...newRunState("conversation-1", 1), repoName: "owner/project" });
    panel.toggle(true);
    const idea = overlayHost().querySelector<HTMLTextAreaElement>('[data-ref="idea"]')!;
    idea.value = "Build from panel";
    idea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onEvent).toHaveBeenLastCalledWith({
      type: "USER_UPDATE_DRAFT",
      idea: "Build from panel",
      repoName: "owner/project",
    });
    overlayHost().querySelector<HTMLButtonElement>('[data-action="start"]')?.click();
    expect(onEvent).toHaveBeenLastCalledWith({
      type: "USER_START",
      idea: "Build from panel",
      repoMode: "existing",
      repoName: "owner/project",
    });
  });

  it("continues an existing conversation rather than starting a new plan", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render({ ...newRunState("conversation-1", 1), repoName: "owner/project" });
    const history = document.createElement("div");
    history.dataset["messageAuthorRole"] = "assistant";
    history.textContent = "Existing project discussion";
    document.getElementById("thread")!.prepend(history);
    nativeComposer().textContent = "Start the next section";
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("composer-submit-button")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(onEvent).toHaveBeenCalledWith(
      {
        type: "USER_START",
        idea: "Start the next section",
        repoMode: "existing",
        repoName: "owner/project",
        resumeExisting: true,
      },
      expect.objectContaining({ text: "Start the next section" }),
    );
  });
});

describe("native composer exclusions", () => {
  it("does not intercept an extension-owned Send or leave the guard enabled after failure", async () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render({ ...newRunState("conversation-1", 1), repoName: "owner/project" });
    nativeComposer().textContent = "Continue the project";
    const send = document.getElementById("composer-submit-button")!;
    const click = () => new MouseEvent("click", { bubbles: true, cancelable: true });
    const owned = click();
    await expect(
      panel.withNativeComposerAccess(async () => {
        send.dispatchEvent(owned);
        throw new Error("submission failed");
      }),
    ).rejects.toThrow("submission failed");
    expect(owned.defaultPrevented).toBe(false);
    expect(onEvent).not.toHaveBeenCalled();
    const manual = click();
    send.dispatchEvent(manual);
    expect(manual.defaultPrevented).toBe(true);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("does not intercept native Enter without a repository or with attachments", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    const state = newRunState("conversation-1", 1);
    panel.render(state);
    const editor = nativeComposer();
    editor.textContent = "Normal chat";
    const enter = () =>
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    const withoutRepo = enter();
    editor.dispatchEvent(withoutRepo);
    expect(withoutRepo.defaultPrevented).toBe(false);
    panel.render({ ...state, repoName: "owner/project" });
    const attachments = document.createElement("div");
    attachments.dataset["composerAttachments"] = "";
    attachments.textContent = "attachment";
    nativeForm().append(attachments);
    const withAttachment = enter();
    editor.dispatchEvent(withAttachment);
    expect(withAttachment.defaultPrevented).toBe(false);
    expect(onEvent).not.toHaveBeenCalled();
  });
});

describe("conversation repository setup", () => {
  it("starts an existing project from its status block without manual repository entry", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    const transcript = document.createElement("section");
    transcript.setAttribute("data-chatgpt-conversation-selection-target", "conversation-1");
    transcript.innerHTML =
      '<div data-message-author-role="assistant"><pre><code></code></pre></div>';
    transcript.querySelector("code")!.textContent = [
      "CHATFREEPT_STATUS: Testing",
      "V: 1",
      "PHASE: Testing",
      "REPO: mlookhere/Chat-FreePT",
      "ITEM: Conversation reliability",
      "NOTE: Validate live rollover",
    ].join("\n");
    document.querySelector("#thread")!.prepend(transcript);

    overlayHost().querySelector<HTMLButtonElement>('[data-action="start"]')?.click();

    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "USER_START",
        repoName: "mlookhere/Chat-FreePT",
        resumeExisting: true,
      }),
    );
  });

  it("normalizes a repository URL and starts planning against that exact repo", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);

    const repo = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]');
    const idea = nativeComposer();
    if (!repo) throw new Error("repository setup input missing");
    repo.value = "https://github.com/Owner/weather-board.git";
    idea.textContent = "Build a tiny weather dashboard";
    overlayHost().querySelector<HTMLButtonElement>('[data-action="start"]')?.click();

    expect(onEvent).toHaveBeenCalledWith(
      {
        type: "USER_START",
        idea: "Build a tiny weather dashboard",
        repoMode: "existing",
        repoName: "Owner/weather-board",
      },
      expect.objectContaining({ editor: idea, text: "Build a tiny weather dashboard" }),
    );
  });

  it("rejects an invalid repository before starting", () => {
    onboardingDone();
    const onEvent = vi.fn();
    const panel = makePanel({ onEvent });
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);

    const repo = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]');
    const idea = nativeComposer();
    if (!repo) throw new Error("repository setup input missing");
    repo.value = "weather-board";
    idea.textContent = "Build it";
    overlayHost().querySelector<HTMLButtonElement>('[data-action="start"]')?.click();

    expect(onEvent).not.toHaveBeenCalled();
    expect(overlayHost().textContent).toContain("Enter a valid owner/repo");
  });

  it("renders the project repository read-only while the project is running", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render({ ...newRunState("conversation-1", 1), repo: "owner/project" });
    panel.toggle(true);

    const repo = overlayHost().querySelector<HTMLInputElement>('[data-ref="reponame"]');
    expect(repo?.value).toBe("owner/project");
    expect(repo?.readOnly).toBe(true);
    expect(overlayHost().textContent).toContain("keeps this repository with the project");
  });

  it("opens repository-first setup without Developer Mode instructions", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    overlayHost().querySelector<HTMLButtonElement>('[data-action="setup-open"]')?.click();

    expect(overlayHost().textContent).toContain("Choose the GitHub repository first");
    expect(overlayHost().textContent).toContain("create a private repository on GitHub");
    expect(overlayHost().innerHTML).toContain("https://github.com/new");
    expect(overlayHost().textContent).not.toContain("Developer mode");
    expect(overlayHost().textContent).not.toContain("Chat FreePT GitHub MCP");
  });
});

describe("first-run and plan-aware setup", () => {
  it("uses one inline first-run setup state without a floating toast", async () => {
    const panel = makePanel();
    await settle();
    expect(host().dataset["onboarding"]).toBe("tip");
    expect(host().dataset["highlighted"]).toBe("true");
    expect(overlayHost().querySelector(".cfpt-onboarding-toast")).toBeNull();

    launcherButton().click();
    expect(host().dataset["onboarding"]).toBe("setup");
    expect(host().dataset["highlighted"]).toBe("false");
    expect(overlayHost().textContent).toContain("Choose the GitHub repository first");

    await panel.acknowledgeSetup();
    expect(host().dataset["onboarding"]).toBe("done");
    expect(stores.local["cfpt:onboarding:v1"]).toEqual({ setupShown: true });
    expect(PANEL_CSS).not.toContain(".cfpt-onboarding-toast");
  });

  it("uses repository-first onboarding", async () => {
    onboardingDone();
    const panel = makePanel();
    panel.render(newRunState("conversation-1", 1));
    panel.toggle(true);
    overlayHost().querySelector<HTMLButtonElement>('[data-action="setup-open"]')?.click();

    expect(overlayHost().textContent).toContain("One project · one repository");
    expect(overlayHost().textContent).toContain("automatic continuation into a new chat");
    expect(overlayHost().textContent).toContain("Needs input");
    expect(overlayHost().textContent).not.toContain("NEEDS_INPUT");
    expect(overlayHost().querySelector('[aria-modal="true"]')).toBeNull();
    expect(overlayHost().textContent).not.toContain("Follow along");
  });

  it("does not re-show onboarding after setup completion", async () => {
    onboardingDone();
    makePanel();
    await settle();

    expect(host().dataset["onboarding"]).toBe("done");
    expect(host().dataset["highlighted"]).toBe("false");
  });

  it("expands companion controls for completion without hiding the editor", () => {
    onboardingDone();
    const panel = makePanel();
    const complete = {
      ...newRunState("conversation-1", 1),
      phase: "complete" as const,
      status: "complete" as const,
      repo: "owner/project",
    };
    panel.render(complete);
    panel.showCompletion(complete);

    expect(host().dataset["expanded"]).toBe("true");
    expect(nativeForm().dataset["cfptTakeover"]).toBeUndefined();
    expect(nativeComposer().getAttribute("contenteditable")).toBe("true");
  });
});

describe("CI checkpoint metadata", () => {
  it("renders reported CI and preserves subsequent metadata changes", () => {
    onboardingDone();
    const panel = makePanel();
    const state = {
      ...newRunState("conversation-1", 1),
      repo: "owner/repo",
      lastMarker: {
        status: "CONTINUE" as const,
        version: 1,
        raw: "continue",
        branch: "work/42-test",
        ci: "Running",
        checks: "1 pending",
        pr: "https://github.com/owner/repo/pull/43",
      },
    };
    panel.render(state);
    const checkpoint = () => overlayHost().querySelector('[data-ref="checkpoint"]');
    expect(checkpoint()?.textContent).toContain("CI (reported): Running");
    expect(checkpoint()?.querySelector("a")?.href).toBe(state.lastMarker.pr);
    panel.render({
      ...state,
      lastMarker: { ...state.lastMarker, ci: "Passed", checks: "1 passed" },
    });
    expect(checkpoint()?.textContent).toContain("CI (reported): Passed");
    expect(checkpoint()?.textContent).toContain("1 passed");
  });

  it("does not turn an untrusted checkpoint URL into a clickable link", () => {
    onboardingDone();
    makePanel().render({
      ...newRunState("conversation-1", 1),
      repo: "owner/repo",
      lastMarker: {
        status: "CONTINUE",
        version: 1,
        raw: "continue",
        url: "https://github.com.evil.example/path",
      },
    });
    const checkpoint = overlayHost().querySelector('[data-ref="checkpoint"]');
    expect(checkpoint?.querySelector("a")).toBeNull();
    expect(checkpoint?.textContent).toContain("github.com.evil.example");
  });
});

describe("compact composer workspace", () => {
  it("keeps secondary sections closed and run controls immediately accessible", () => {
    onboardingDone();
    const panel = makePanel();
    panel.render({
      ...newRunState("conversation-1", 1),
      repo: "owner/repo",
      phase: "developing",
      status: "streaming",
    });
    panel.toggle(true);

    expect(overlayHost().querySelectorAll("details[open]")).toHaveLength(0);
    expect(overlayHost().querySelector('[data-section="queue"]')).not.toBeNull();
    expect(overlayHost().querySelector('[data-section="diagnostics"]')).not.toBeNull();
    expect(overlayHost().textContent).toContain("Continuous mode");
    expect(overlayHost().textContent).toContain("Message queue · 0");
    expect(overlayHost().querySelector('.cfpt-runbar [data-action="pause"]')).not.toBeNull();
    expect(overlayHost().querySelector('.cfpt-runbar [data-action="stop"]')).not.toBeNull();
    expect(nativeForm().hasAttribute("data-cfpt-wide")).toBe(true);
    panel.dispose();
    expect(nativeForm().hasAttribute("data-cfpt-wide")).toBe(false);
  });

  it("retains an open queue and the native draft across status changes", () => {
    onboardingDone();
    const panel = makePanel();
    const state = {
      ...newRunState("conversation-1", 1),
      repo: "owner/repo",
      phase: "developing" as const,
      status: "streaming" as const,
    };
    panel.render(state);
    panel.toggle(true);
    const drawer = (): HTMLDetailsElement =>
      overlayHost().querySelector<HTMLDetailsElement>('[data-section="queue"]')!;
    drawer().open = true;
    const input = nativeComposer();
    input.textContent = "Keep this instruction";
    input.focus();

    panel.render({ ...state, status: "cooldown" });

    expect(drawer().open).toBe(true);
    expect(nativeComposer()).toBe(input);
    expect(input.textContent).toBe("Keep this instruction");
    expect(document.activeElement).toBe(input);
    expect(overlayHost().querySelector('[data-ref="queue-next"]')).toBeNull();
    panel.render({ ...state, conversationId: "conversation-2" });
    expect(drawer().open).toBe(false);
    expect(input.textContent).toBe("Keep this instruction");
  });

  it("removes width ownership from a replaced native form", async () => {
    onboardingDone();
    makePanel();
    const original = nativeForm();
    const replacement = original.cloneNode(true) as HTMLFormElement;
    replacement.querySelector("#cfpt-root")?.remove();
    replacement.querySelector("#cfpt-overlay-root")?.remove();
    original.replaceWith(replacement);
    await settle();

    expect(original.hasAttribute("data-cfpt-wide")).toBe(false);
    expect(replacement.hasAttribute("data-cfpt-wide")).toBe(true);
    expect(document.querySelectorAll("#cfpt-root")).toHaveLength(1);
  });
});
