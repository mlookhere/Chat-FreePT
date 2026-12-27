import type { MachineEvent } from "../../common/state-machine";
import { normalizeRepositoryInput } from "../../common/repository";
import type { RunState } from "../../common/types";
import { captureNativeDraft, clearNativeDraft, type NativeDraft } from "../composer";
import type { DiagnosticsStatus } from "../diagnostics";
import { isExtensionContextInvalidated } from "../extension-context";
import { query, queryGuideTarget } from "../selectors";
import { lastMessageRole, latestRepository, toolCallIndicatorVisible } from "../transcript";
import { NativeComposerHost } from "./native-composer";
import { OVERLAY_CSS, PANEL_CSS } from "./styles";
import {
  airplaneSvg,
  launcherState,
  panelViewKey,
  renderPanelBody,
  repositorySetupHtml,
  updateDiagnosticsDom,
  updatePanelDynamic,
} from "./view";

export interface PanelHooks {
  onEvent: (event: MachineEvent, draft?: NativeDraft) => Promise<boolean> | void;
  getHandoffPrompt: () => string;
  getDiagnosticsStatus?: () => DiagnosticsStatus;
  onDiagnosticsStart?: () => void;
  onDiagnosticsStop?: () => void;
  onDiagnosticsExport?: () => void;
  onContextInvalidated?: () => void;
}

interface OnboardingState {
  setupShown: boolean;
}

const ONBOARDING_KEY = "cfpt:onboarding:v1";
const DEFAULT_ONBOARDING: OnboardingState = {
  setupShown: false,
};

function normalizeOnboarding(value: unknown): OnboardingState {
  if (!value || typeof value !== "object") return { ...DEFAULT_ONBOARDING };
  const candidate = value as Partial<OnboardingState>;
  return { setupShown: candidate.setupShown === true };
}

/** Native launcher and additive controls; ChatGPT retains its own editor. */
export class Panel {
  private readonly host: HTMLSpanElement;
  private readonly launcherShadow: ShadowRoot;
  private readonly launcher: HTMLButtonElement;
  private readonly overlayHost: HTMLDivElement;
  private readonly overlayStyle = document.createElement("style");
  private readonly takeoverBackdropEl: HTMLDivElement;
  private readonly panelEl: HTMLDivElement;
  private readonly setupBackdropEl: HTMLDivElement;
  private readonly nativeComposer: NativeComposerHost;
  private readonly mountObserver: MutationObserver;
  private readonly themeObserver: MutationObserver;
  private lastViewKey = "";
  private lastConversationId = "";
  private stopArmed = false;
  private queueSavePending = false;
  private runStartedAt = 0;
  private idle = false;
  private nativeAccessDepth = 0;
  private passive = false;
  private queueSaveStatus = "";
  private mountQueued = false;
  private disposed = false;
  private onboarding = { ...DEFAULT_ONBOARDING };
  private diagnosticsStatus: DiagnosticsStatus = { recording: false, records: 0, dropped: 0 };

  constructor(private readonly hooks: PanelHooks) {
    this.diagnosticsStatus = hooks.getDiagnosticsStatus?.() ?? this.diagnosticsStatus;
    const launcherParts = this.createLauncher();
    this.host = launcherParts.host;
    this.launcherShadow = launcherParts.shadow;
    this.launcher = launcherParts.button;

    const overlay = this.createOverlay();
    this.overlayHost = overlay.host;
    this.overlayStyle.textContent = OVERLAY_CSS;
    document.head.appendChild(this.overlayStyle);
    this.takeoverBackdropEl = overlay.backdrop;
    this.panelEl = overlay.panel;
    this.setupBackdropEl = overlay.setup;
    this.nativeComposer = new NativeComposerHost(this.overlayHost);

    this.bindEvents();
    this.mountObserver = new MutationObserver(() => this.scheduleMount());
    this.mountObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-app-shell-active-page", "hidden", "aria-hidden"],
    });
    this.themeObserver = new MutationObserver(() => this.nativeComposer.syncTheme());
    const themeOptions: MutationObserverInit = {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-color-scheme"],
    };
    this.themeObserver.observe(document.documentElement, themeOptions);
    if (document.body) this.themeObserver.observe(document.body, themeOptions);
    this.mount();
    void this.initOnboarding();
  }

  setDiagnosticsStatus(status: DiagnosticsStatus): void {
    this.diagnosticsStatus = status;
    updateDiagnosticsDom(this.panelEl, status);
  }

  async withNativeComposerAccess<T>(task: () => Promise<T>): Promise<T> {
    this.nativeAccessDepth += 1;
    try {
      return await task();
    } finally {
      this.nativeAccessDepth -= 1;
    }
  }

  toggle(force?: boolean): void {
    if (this.disposed) return;
    const show = force ?? this.takeoverBackdropEl.classList.contains("cfpt-hidden");
    this.takeoverBackdropEl.classList.toggle("cfpt-hidden", !show);
    this.panelEl.classList.toggle("cfpt-hidden", !show);
    this.overlayHost.dataset["expanded"] = String(show);
    this.host.dataset["expanded"] = String(show);
    this.launcher.setAttribute("aria-expanded", String(show));
    this.launcher.setAttribute("aria-label", show ? "Close Chat FreePT" : "Open Chat FreePT");
    if (show) {
      this.mount();
    } else {
      this.setupBackdropEl.classList.add("cfpt-hidden");
    }
  }

  render(state: RunState, passive = false): void {
    if (this.disposed) return;
    this.runStartedAt = state.startedAt;
    this.idle = state.status === "idle";
    this.passive = passive;
    const visualState = passive ? "attention" : launcherState(state);
    this.host.dataset["state"] = visualState;
    this.host.dataset["status"] = state.status;
    this.host.dataset["phase"] = state.phase;
    this.launcher.dataset["state"] = visualState;

    const viewKey = panelViewKey(state, passive);
    if (viewKey !== this.lastViewKey || state.conversationId !== this.lastConversationId) {
      this.lastViewKey = viewKey;
      this.stopArmed = false;
      this.renderView(state, passive);
      if (state.lastLifecycleSignal === "checkpoint-restored") this.toggle(true);
    }
    this.syncProjectFields(state);
    updatePanelDynamic(this.panelEl, state, this.diagnosticsStatus);
    this.mount();
  }

  private syncProjectFields(state: RunState): void {
    const field = this.panelEl.querySelector<HTMLInputElement>('[data-ref="reponame"]');
    if (
      field &&
      field !== document.activeElement &&
      field.value !== (state.repo ?? state.repoName)
    ) {
      field.value = state.repo ?? state.repoName;
    }
    const idea = this.panelEl.querySelector<HTMLTextAreaElement>('[data-ref="idea"]');
    if (idea && idea !== document.activeElement && idea.value !== state.idea) {
      idea.value = state.idea;
    }
  }

  private renderView(state: RunState, passive: boolean): void {
    const sameConversation = this.lastConversationId === state.conversationId;
    this.lastConversationId = state.conversationId;
    const sections = this.panelEl.querySelectorAll<HTMLDetailsElement>("details[open]");
    const openSections = sameConversation
      ? Array.from(sections, (el) => el.dataset["section"])
      : [];
    const active = document.activeElement;

    this.panelEl.innerHTML = renderPanelBody(state, passive);
    if (!sameConversation) {
      this.queueSaveStatus = "";
      return;
    }
    this.setQueueSaveStatus(this.queueSaveStatus);
    for (const section of this.panelEl.querySelectorAll<HTMLDetailsElement>("details")) {
      section.open = openSections.includes(section.dataset["section"]);
    }
    this.restoreFieldFocus(active);
  }

  private restoreFieldFocus(active: Element | null): void {
    if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) return;
    if (active.isConnected && !this.overlayHost.contains(active)) return;
    const ref = active.dataset["ref"];
    if (!ref) return;
    const field = Array.from(
      this.panelEl.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"),
    ).find((candidate) => candidate.dataset["ref"] === ref);
    if (!field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(active.selectionStart, active.selectionEnd);
  }

  dispose(): void {
    this.disposed = true;
    document.removeEventListener("click", this.onNativeSend, true);
    document.removeEventListener("keydown", this.onNativeSend, true);
    document.removeEventListener("submit", this.onNativeSend, true);
    this.mountObserver.disconnect();
    this.themeObserver.disconnect();
    this.nativeComposer.dispose();
    this.host.remove();
    this.overlayHost.remove();
    this.overlayStyle.remove();
  }

  async acknowledgeSetup(): Promise<void> {
    if (this.disposed) return;
    this.setupBackdropEl.classList.add("cfpt-hidden");
    if (this.host.dataset["expanded"] === "true") this.panelEl.classList.remove("cfpt-hidden");
    this.onboarding.setupShown = true;
    this.host.dataset["onboarding"] = "done";
    this.host.dataset["highlighted"] = "false";
    const tooltip = this.launcherShadow.querySelector<HTMLElement>("#cfpt-launcher-tooltip");
    if (tooltip) tooltip.textContent = "Chat FreePT";
    await this.persistOnboarding();
  }

  showCompletion(_state: RunState): void {
    this.toggle(true);
  }

  private createLauncher(): {
    host: HTMLSpanElement;
    shadow: ShadowRoot;
    button: HTMLButtonElement;
  } {
    const host = document.createElement("span");
    host.id = "cfpt-root";
    host.dataset["cfptEmbedded"] = "true";
    host.dataset["cfptLauncher"] = "airplane";
    host.dataset["cfptHost"] = "launcher";
    host.dataset["expanded"] = "false";
    host.dataset["onboarding"] = "loading";
    host.dataset["highlighted"] = "false";
    host.dataset["fallback"] = "false";

    const shadow = host.attachShadow({ mode: "closed" });
    appendStyle(shadow);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cfpt-launcher";
    button.setAttribute("aria-label", "Open Chat FreePT");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-describedby", "cfpt-launcher-tooltip");
    button.innerHTML = airplaneSvg();
    button.addEventListener("pointerover", (event) => event.stopPropagation());
    button.addEventListener("mouseover", (event) => event.stopPropagation());
    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("mousedown", (event) => event.stopPropagation());
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      this.onLauncherClick();
    });

    const tooltip = document.createElement("span");
    tooltip.id = "cfpt-launcher-tooltip";
    tooltip.className = "cfpt-launcher-tooltip";
    tooltip.setAttribute("role", "tooltip");
    tooltip.textContent = "Chat FreePT";
    shadow.append(button, tooltip);
    return { host, shadow, button };
  }

  private createOverlay(): {
    host: HTMLDivElement;
    backdrop: HTMLDivElement;
    panel: HTMLDivElement;
    setup: HTMLDivElement;
  } {
    const host = document.createElement("div");
    host.id = "cfpt-overlay-root";
    host.dataset["cfptHost"] = "overlay";
    host.dataset["expanded"] = "false";
    // Keep editable controls in the light DOM so page-level shortcuts see the real input.

    const backdrop = document.createElement("div");
    backdrop.className = "cfpt-takeover-backdrop cfpt-hidden";
    const panel = document.createElement("div");
    panel.className = "cfpt-panel cfpt-hidden";
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Chat FreePT controls");
    backdrop.appendChild(panel);
    host.appendChild(backdrop);

    const setup = document.createElement("div");
    setup.className = "cfpt-setup-backdrop cfpt-hidden";
    host.appendChild(setup);
    return { host, backdrop, panel, setup };
  }

  private bindEvents(): void {
    document.addEventListener("click", this.onNativeSend, true);
    document.addEventListener("keydown", this.onNativeSend, true);
    document.addEventListener("submit", this.onNativeSend, true);
    this.overlayHost.addEventListener("click", (event) => {
      this.stopComposerPropagation(event);
      this.onClick(event);
    });
    this.overlayHost.addEventListener("pointerdown", (event) =>
      this.stopComposerPropagation(event),
    );
    this.overlayHost.addEventListener("mousedown", (event) => this.stopComposerPropagation(event));
    this.overlayHost.addEventListener("focusin", (event) => {
      this.stopComposerPropagation(event);
    });
    this.overlayHost.addEventListener("beforeinput", (event) =>
      this.stopComposerPropagation(event),
    );
    this.overlayHost.addEventListener("input", (event) => {
      this.stopComposerPropagation(event);
      const field = event.target;
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
        this.persistProjectDraftField(field);
      }
    });
    for (const type of ["copy", "cut", "paste"]) {
      this.overlayHost.addEventListener(type, (event) => this.stopComposerPropagation(event));
    }
    for (const type of ["compositionstart", "compositionupdate"]) {
      this.overlayHost.addEventListener(type, (event) => this.stopComposerPropagation(event));
    }
    this.overlayHost.addEventListener("compositionend", (event) =>
      this.stopComposerPropagation(event),
    );
    this.overlayHost.addEventListener("keyup", (event) => this.stopComposerPropagation(event));
    this.overlayHost.addEventListener("keydown", (event) => {
      this.stopComposerPropagation(event);
      this.onKeyDown(event);
    });
    this.takeoverBackdropEl.addEventListener("click", (event) => {
      if (event.target === this.takeoverBackdropEl) this.toggle(false);
    });
    this.setupBackdropEl.addEventListener("click", (event) => {
      if (event.target === this.setupBackdropEl) void this.acknowledgeSetup();
    });
  }

  private persistProjectDraftField(field: HTMLInputElement | HTMLTextAreaElement): void {
    const ref = field.dataset["ref"];
    if (ref !== "reponame" && ref !== "idea") return;
    this.hooks.onEvent({
      type: "USER_UPDATE_DRAFT",
      repoName: this.refValue("reponame"),
      idea: this.refValue("idea"),
    });
  }

  private stopComposerPropagation(event: Event): void {
    if (
      event.composedPath().includes(this.panelEl) ||
      event.composedPath().includes(this.setupBackdropEl)
    ) {
      event.stopPropagation();
    }
  }

  private onKeyDown(event: Event): void {
    if (!(event instanceof KeyboardEvent) || event.key !== "Escape") return;
    if (!this.setupBackdropEl.classList.contains("cfpt-hidden")) {
      void this.acknowledgeSetup();
      return;
    }
    if (this.host.dataset["expanded"] === "true") this.toggle(false);
  }

  private onLauncherClick(): void {
    if (this.host.dataset["onboarding"] === "tip") {
      this.showSetupPanel();
      return;
    }
    this.toggle();
  }

  private async initOnboarding(): Promise<void> {
    try {
      const found = await chrome.storage.local.get(ONBOARDING_KEY);
      this.onboarding = normalizeOnboarding(found[ONBOARDING_KEY]);
    } catch (error) {
      if (this.handleInvalidatedContext(error)) return;
      this.onboarding = { ...DEFAULT_ONBOARDING };
    }
    if (this.disposed) return;
    if (!this.onboarding.setupShown) this.showLauncherTip();
    else this.host.dataset["onboarding"] = "done";
  }

  private async persistOnboarding(): Promise<void> {
    try {
      await chrome.storage.local.set({ [ONBOARDING_KEY]: this.onboarding });
    } catch (error) {
      this.handleInvalidatedContext(error);
    }
  }

  private handleInvalidatedContext(error: unknown): boolean {
    if (!isExtensionContextInvalidated(error)) return false;
    this.dispose();
    queueMicrotask(() => this.hooks.onContextInvalidated?.());
    return true;
  }

  private showLauncherTip(): void {
    this.setupBackdropEl.classList.add("cfpt-hidden");
    this.host.dataset["onboarding"] = "tip";
    this.host.dataset["highlighted"] = "true";
    const tooltip = this.launcherShadow.querySelector<HTMLElement>("#cfpt-launcher-tooltip");
    if (tooltip) tooltip.textContent = "Chat FreePT — open automation controls";
  }

  private showSetupPanel(): void {
    this.host.dataset["highlighted"] = "false";
    const tooltip = this.launcherShadow.querySelector<HTMLElement>("#cfpt-launcher-tooltip");
    if (tooltip) tooltip.textContent = "Chat FreePT";
    this.toggle(true);
    this.panelEl.classList.add("cfpt-hidden");
    this.setupBackdropEl.innerHTML = repositorySetupHtml();
    this.setupBackdropEl.classList.remove("cfpt-hidden");
    this.host.dataset["onboarding"] = "setup";
    queueMicrotask(() => {
      this.setupBackdropEl.querySelector<HTMLButtonElement>("button")?.focus();
    });
  }

  private scheduleMount(): void {
    if (this.disposed || this.mountQueued) return;
    this.mountQueued = true;
    queueMicrotask(() => {
      this.mountQueued = false;
      this.mount();
    });
  }

  private mount(): void {
    if (this.disposed) return;
    const plus = queryGuideTarget("composerPlusButton");
    if (plus?.parentElement) {
      if (plus.nextElementSibling !== this.host) plus.insertAdjacentElement("afterend", this.host);
      this.host.dataset["fallback"] = "false";
    } else {
      const anchor =
        this.nativeComposer.surface() ?? this.nativeComposer.form() ?? query("composerHeader");
      if (anchor && this.host.parentElement !== anchor) anchor.appendChild(this.host);
      if (!anchor) this.host.remove();
      this.host.dataset["fallback"] = "true";
    }

    this.nativeComposer.mountOverlay();
    this.nativeComposer.syncTheme();
  }

  private replyInChat(button: HTMLElement): void {
    const editor = query("composer");
    if (editor instanceof HTMLElement) {
      this.toggle(false);
      editor.focus();
      if (editor === document.activeElement || editor.contains(document.activeElement)) return;
      this.toggle(true);
    }
    button.textContent = "Chat editor unavailable — try again";
  }

  private onClick(event: Event): void {
    event.stopPropagation();
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!target) return;
    switch (target.dataset["action"]) {
      case "close":
        this.toggle(false);
        break;
      case "start":
        this.startProject();
        break;
      case "startdev":
        this.hooks.onEvent({ type: "USER_START_DEVELOPMENT" });
        break;
      case "pause":
        this.hooks.onEvent({ type: "USER_PAUSE" });
        break;
      case "resume":
        this.hooks.onEvent({ type: "USER_RESUME" });
        break;
      case "sendnow":
        this.hooks.onEvent({ type: "COOLDOWN_ELAPSED" });
        break;
      case "reply":
        this.replyInChat(target);
        break;
      case "stop":
        this.stopRun(target);
        break;
      case "newproject":
        this.hooks.onEvent({ type: "USER_NEW_PROJECT" });
        break;
      case "copyhandoff":
        this.copyHandoff(target);
        break;
      default:
        this.onSecondaryAction(target);
        break;
    }
  }

  private onSecondaryAction(target: HTMLElement): void {
    switch (target.dataset["action"]) {
      case "savequeue":
        void this.saveQueuedMessage();
        break;
      case "queue-up":
        this.hooks.onEvent({
          type: "USER_MOVE_QUEUE",
          index: Number(target.dataset["index"]),
          direction: -1,
        });
        break;
      case "queue-down":
        this.hooks.onEvent({
          type: "USER_MOVE_QUEUE",
          index: Number(target.dataset["index"]),
          direction: 1,
        });
        break;
      case "queue-remove":
        this.hooks.onEvent({
          type: "USER_REMOVE_QUEUE",
          index: Number(target.dataset["index"]),
        });
        break;
      case "clearqueue":
        this.hooks.onEvent({ type: "USER_CLEAR_QUEUE" });
        break;
      case "queue-delivered":
      case "queue-retry":
        this.hooks.onEvent({
          type: "USER_RESOLVE_QUEUE",
          delivered: target.dataset["action"] === "queue-delivered",
        });
        break;
      case "setup-open":
        this.showSetupPanel();
        break;
      case "setup-done":
        void this.acknowledgeSetup();
        break;
      case "diagnostics-start":
        this.hooks.onDiagnosticsStart?.();
        break;
      case "diagnostics-stop":
        this.hooks.onDiagnosticsStop?.();
        break;
      case "diagnostics-export":
        this.hooks.onDiagnosticsExport?.();
        break;
    }
  }

  private readonly onNativeSend = (event: Event): void => {
    if (this.nativeAccessDepth > 0 || !this.canStart() || event.defaultPrevented) return;
    if (!normalizeRepositoryInput(this.refValue("reponame"))) return;
    const draft = captureNativeDraft();
    const send = query("sendButton");
    if (!draft || !(send instanceof HTMLButtonElement)) return;
    if (!this.isNativeSubmission(event, draft, send)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.startProject(draft);
  };

  private canStart(): boolean {
    return !this.disposed && !this.passive && this.idle;
  }

  private isNativeSubmission(event: Event, draft: NativeDraft, send: HTMLButtonElement): boolean {
    if (send.disabled || send.getAttribute("aria-disabled") === "true") return false;
    if (!draft.form.contains(send) || !(event.target instanceof Node)) return false;
    if (event.type === "click") return send.contains(event.target);
    if (event.type === "submit") return event.target === draft.form;
    return (
      event instanceof KeyboardEvent &&
      draft.editor.contains(event.target) &&
      this.isPlainEnter(event)
    );
  }

  private isPlainEnter(event: KeyboardEvent): boolean {
    return (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.isComposing &&
      !event.repeat
    );
  }

  private projectError(ref: string, message: string): void {
    const error = this.panelEl.querySelector<HTMLElement>(`[data-ref="${ref}"]`);
    if (error) error.textContent = message;
  }

  private startProject(nativeDraft?: NativeDraft): void {
    if (!this.canStart()) return;
    const input = this.refValue("reponame").trim();
    const checkpointRepo = latestRepository(this.lastConversationId);
    const repo = normalizeRepositoryInput(input || checkpointRepo || "");
    if (!repo) {
      this.projectError("repo-error", "Enter a valid owner/repo or root GitHub repository URL.");
      return;
    }
    if (query("stopButton") || toolCallIndicatorVisible()) {
      this.projectError("brief-error", "Current ChatGPT turn is active. Start when it finishes.");
      return;
    }
    if (checkpointRepo && checkpointRepo.toLowerCase() !== repo.toLowerCase()) {
      this.projectError("repo-error", "This conversation has a different repository checkpoint.");
      return;
    }
    this.submitProject(repo, nativeDraft);
  }

  private submitProject(repo: string, nativeDraft?: NativeDraft): void {
    const draft = nativeDraft ?? captureNativeDraft();
    const existing = lastMessageRole() !== null;
    const idea =
      nativeDraft?.text.trim() ||
      this.refValue("idea").trim() ||
      draft?.text.trim() ||
      (existing ? "Continue the existing project from its current state." : "");
    if (!idea) {
      this.projectError(
        "brief-error",
        "Enter a project description or write it in the chat composer.",
      );
      return;
    }
    if (draft && draft.text.trim() !== idea) {
      this.projectError(
        "brief-error",
        "Two different drafts exist. Use one project brief at a time.",
      );
      return;
    }
    const event = {
      type: "USER_START",
      idea,
      repoMode: "existing",
      repoName: repo,
      ...(existing ? { resumeExisting: true as const } : {}),
    } as const;
    this.blurProjectField();
    if (draft) this.hooks.onEvent(event, draft);
    else this.hooks.onEvent(event);
  }

  private blurProjectField(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.panelEl.contains(active)) active.blur();
  }

  private async saveQueuedMessage(): Promise<void> {
    if (this.queueSavePending || this.passive) return;
    const draft = captureNativeDraft();
    if (!draft) {
      this.setQueueSaveStatus("Enter plain text in chat. Send attachments directly in chat.");
      return;
    }
    const conversationId = this.lastConversationId;
    const startedAt = this.runStartedAt;
    this.queueSavePending = true;
    this.setQueueSaveStatus("Saving…");
    try {
      const saved = await this.hooks.onEvent({
        type: "USER_QUEUE_NEXT",
        text: draft.text.trim(),
        nativeDraft: true,
      });
      if (!this.isCurrentRun(conversationId, startedAt)) return;
      this.finishQueueSave(saved === true, draft);
    } catch {
      if (this.isCurrentRun(conversationId, startedAt)) {
        this.finishQueueSave(false, draft);
      }
    } finally {
      this.queueSavePending = false;
    }
  }

  private isCurrentRun(conversationId: string, startedAt: number): boolean {
    return (
      !this.disposed &&
      !this.passive &&
      conversationId === this.lastConversationId &&
      startedAt === this.runStartedAt
    );
  }

  private finishQueueSave(saved: boolean, draft: NativeDraft): void {
    if (!saved) {
      this.setQueueSaveStatus("Save not confirmed. Check the queue before trying again.");
      return;
    }
    const cleared = clearNativeDraft(draft);
    if (cleared) {
      this.hooks.onEvent({ type: "USER_QUEUE_DRAFT_CLEARED", text: draft.text.trim() });
    }
    this.setQueueSaveStatus(
      cleared
        ? "Message queued."
        : "Message queued. Draft preserved; queue again to retry clearing, not resend.",
    );
  }

  private setQueueSaveStatus(message: string): void {
    this.queueSaveStatus = message;
    const status = this.panelEl.querySelector<HTMLElement>('[data-ref="queue-save-status"]');
    if (status) status.textContent = message;
  }

  private stopRun(target: HTMLElement): void {
    if (!this.stopArmed) {
      this.stopArmed = true;
      target.textContent = "Confirm stop";
      setTimeout(() => {
        this.stopArmed = false;
        if (target.isConnected) target.textContent = "Stop";
      }, 3000);
      return;
    }
    this.hooks.onEvent({ type: "USER_STOP" });
  }

  private copyHandoff(target: HTMLElement): void {
    const prompt = this.hooks.getHandoffPrompt();
    void navigator.clipboard.writeText(prompt).then(() => {
      target.textContent = "Copied — paste it into a new chat";
    });
  }

  private refValue(ref: string): string {
    const el = this.panelEl.querySelector(`[data-ref="${ref}"]`) as
      HTMLTextAreaElement | HTMLInputElement | null;
    return el?.value ?? "";
  }
}

function appendStyle(root: ShadowRoot): void {
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  root.appendChild(style);
}
