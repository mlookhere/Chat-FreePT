import { canResolvePendingQueue, queuedMessages } from "../../common/state-machine";
import type { RunState } from "../../common/types";
import type { DiagnosticsStatus } from "../diagnostics";
import { healthCheck } from "../selectors";

const STATUS_LABEL: Record<string, string> = {
  idle: "Idle",
  inserting: "Writing prompt…",
  sending: "Sending…",
  streaming: "ChatGPT is working…",
  cooldown: "Waiting to auto-continue…",
  awaiting_user: "Waiting for you",
  paused: "Paused",
  error: "Paused on a problem",
  complete: "Complete",
};

const MARKER_LABEL: Record<string, string> = {
  CONTINUE: "Continue",
  NEEDS_INPUT: "Needs input",
  PLAN_READY: "Plan ready",
  TESTING: "Testing",
  COMPLETE: "Complete",
  ERROR: "Error",
};

const LIFECYCLE_LABEL: Record<string, string> = {
  "generation-start": "Generation started",
  "generation-complete": "Generation completed",
  "generation-interrupted": "Generation interrupted",
  "permission-continued": "Permission continued",
  "conversation-handoff": "Conversation handoff",
  "conversation-handoff-started": "New conversation started",
  "interruption-resumed": "Interruption resumed",
  "interruption-recovered": "Interruption recovered",
  "checkpoint-restored": "Existing conversation detected",
  "checkpoint-resumed": "Existing project resumed",
};

function humanizeToken(value: string): string {
  const words = value.replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? humanizeToken(status);
}

function markerLabel(status: string): string {
  return MARKER_LABEL[status] ?? humanizeToken(status);
}

function lifecycleLabel(signal: string): string {
  return LIFECYCLE_LABEL[signal] ?? humanizeToken(signal);
}

function esc(text: string): string {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function canQueueNext(state: RunState): boolean {
  return state.phase === "planning" || state.phase === "developing";
}

export function airplaneSvg(): string {
  return `
    <svg class="cfpt-airplane" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M12 2.5c-.8 0-1.4.6-1.4 1.4v5.3L3 13.8v2l7.6-2.4v4.2l-2.3 1.7v1.4l3.7-1.1 3.7 1.1v-1.4l-2.3-1.7v-4.2l7.6 2.4v-2l-7.6-4.6V3.9c0-.8-.6-1.4-1.4-1.4Z"></path>
    </svg>`;
}

export function repositorySetupHtml(): string {
  return `
    <section class="cfpt-setup-card" role="region" aria-labelledby="cfpt-setup-title">
      <button class="cfpt-icon-close" type="button" data-action="setup-done" aria-label="Close repository setup">×</button>
      <div class="cfpt-setup-icon" aria-hidden="true">${airplaneSvg()}</div>
      <div class="cfpt-plan-badge">One project · one repository</div>
      <h2 id="cfpt-setup-title">Choose the GitHub repository first</h2>
      <p class="cfpt-setup-lead">Chat FreePT keeps the project tied to this repository while it works, including automatic continuation into a new chat if the current conversation reaches its limit.</p>
      <ol class="cfpt-setup-steps">
        <li>For a new project, <a class="cfpt-link" href="https://github.com/new" target="_blank" rel="noreferrer noopener">create a private repository on GitHub</a>.</li>
        <li>Return here and enter <strong>owner/repo</strong> or the root GitHub repository URL.</li>
        <li>Describe the project and press <strong>Start planning</strong>.</li>
        <li>ChatGPT verifies write access and CI capabilities against that exact repository. Missing access stops with <strong>Needs input</strong>.</li>
      </ol>
      <p class="cfpt-setup-footnote">Once planning starts, Chat FreePT keeps using this repository for the project.</p>
      <div class="cfpt-setup-actions">
        <button class="cfpt-btn cfpt-btn-primary" type="button" data-action="setup-done">Continue</button>
      </div>
    </section>`;
}

export function launcherState(state: RunState): string {
  if (state.status === "error") return "error";
  if (state.status === "awaiting_user") return "attention";
  if (state.status === "complete") return "done";
  if (state.status === "idle") return "idle";
  return "run";
}

export function panelViewKey(state: RunState, passive: boolean): string {
  return JSON.stringify([
    state.phase,
    state.status,
    state.pauseReason,
    state.errorCode,
    state.planSummary,
    state.repo,
    state.lastUserText,
    checkpointViewKey(state.lastMarker),
    state.lastLifecycleSignal,
    queuedMessages(state),
    state.pendingQueuedUserText,
    passive,
  ]);
}

function checkpointViewKey(marker: RunState["lastMarker"]): unknown[] {
  if (!marker) return [];
  return [
    marker.status,
    marker.item,
    marker.note,
    marker.url,
    marker.branch,
    marker.issue,
    marker.pr,
    marker.ci,
    marker.checks,
    marker.actions,
  ];
}

export function renderPanelBody(state: RunState, passive: boolean): string {
  const running =
    !passive && ["inserting", "sending", "streaming", "cooldown"].includes(state.status);
  const content = passive ? passiveHtml(state) : running ? "" : statusBodyHtml(state);
  const note = state.lastMarker?.note;
  return `
    ${toolbarHtml(state, passive, running)}
    <div class="cfpt-body">
      ${healthWarningHtml(state)}
      ${content}
      ${note ? `<p class="cfpt-latest-note" title="${esc(note)}">${esc(note)}</p>` : ""}
      <div class="cfpt-drawers">${drawersHtml(state, passive, running)}</div>
    </div>
  `;
}

function healthWarningHtml(state: RunState): string {
  if (state.status !== "error" || state.errorCode !== "composer-insert-failed") return "";
  const { missing } = healthCheck();
  if (!missing.length) return "";
  return `<div class="cfpt-warn">ChatGPT's page structure changed — missing: ${esc(
    missing.join(", "),
  )}. Auto-run cannot operate until the extension is updated.</div>`;
}

function toolbarHtml(state: RunState, passive: boolean, running: boolean): string {
  const repo = esc(state.repo ?? "No repository selected");
  const item = state.lastMarker?.item;
  return `
    <div class="cfpt-panel-head">
      <strong>Chat FreePT</strong>
      <div class="cfpt-summary">
        <span class="cfpt-repo" title="${repo}">${repo}</span>
        <span class="cfpt-chip">${esc(phaseLabel(state.phase))}</span>
        <span class="cfpt-chip" title="Assistant-reported CI; not independently verified">CI: ${esc(state.lastMarker?.ci ?? "Unknown")}</span>
        ${passive ? "" : '<span class="cfpt-chip" title="Chat FreePT keeps the project moving automatically">Continuous mode</span>'}
        ${item ? `<span class="cfpt-chip" title="${esc(item)}">${esc(item)}</span>` : ""}
      </div>
      ${running ? runningHtml(state) : ""}
      <button class="cfpt-panel-close" type="button" data-action="close" aria-label="Collapse Chat FreePT controls">${airplaneSvg()}<span>Hide</span></button>
    </div>
  `;
}

function drawersHtml(state: RunState, passive: boolean, running: boolean): string {
  const context = conversationContextHtml(state);
  const checkpoint = checkpointHtml(state);
  return [
    passive ? "" : automationControlsHtml(state),
    running ? detailHtml("activity", "Activity", activityHtml()) : "",
    context ? detailHtml("context", "Last user message", context) : "",
    checkpoint ? detailHtml("checkpoint", "Checkpoint", checkpoint) : "",
    detailHtml("diagnostics", "Diagnostics", diagnosticsHtml()),
  ].join("");
}

function detailHtml(id: string, label: string, body: string): string {
  return `<details class="cfpt-detail" data-section="${id}">
    <summary>${esc(label)}</summary>
    <div class="cfpt-detail-body">${body}</div>
  </details>`;
}

export function updatePanelDynamic(
  panel: HTMLElement,
  state: RunState,
  diagnostics: DiagnosticsStatus,
): void {
  const counters = panel.querySelector('[data-ref="counters"]');
  if (counters) {
    const bits = [`auto-continues: ${state.autoSends}`];
    const queueDepth = queuedMessages(state).length;
    if (queueDepth) bits.push(`queue: ${queueDepth}`);
    if (state.lastMarker?.item) bits.push(`item ${state.lastMarker.item}`);
    if (state.repo) bits.push(state.repo);
    counters.textContent = bits.join(" · ");
  }

  const logEl = panel.querySelector<HTMLElement>('[data-ref="log"]');
  if (logEl) {
    logEl.innerHTML = state.log
      .slice(-8)
      .map((entry) => {
        const time = new Date(entry.at).toLocaleTimeString();
        return `<div class="${esc(entry.kind)}">${esc(time)} ${esc(entry.text)}</div>`;
      })
      .join("");
    logEl.scrollTop = logEl.scrollHeight;
  }

  const statusLine = panel.querySelector('[data-ref="statusline"]');
  if (statusLine) statusLine.textContent = statusLabel(state.status);
  updateDiagnosticsDom(panel, diagnostics);
}

export function updateDiagnosticsDom(panel: HTMLElement, status: DiagnosticsStatus): void {
  const summary = panel.querySelector<HTMLElement>('[data-section="diagnostics"] > summary');
  const title = status.recording ? `Diagnostics · ${status.records}` : "Diagnostics";
  if (summary && summary.textContent !== title) summary.textContent = title;
  const line = panel.querySelector<HTMLElement>('[data-ref="diagnostics-status"]');
  const message = diagnosticsStatusText(status);
  if (line && line.textContent !== message) line.textContent = message;

  setActionDisabled(panel, "diagnostics-start", status.recording);
  setActionDisabled(panel, "diagnostics-stop", !status.recording);
  setActionDisabled(panel, "diagnostics-export", status.records === 0);
}

function diagnosticsStatusText(status: DiagnosticsStatus): string {
  if (status.recording) {
    const trimmed = status.dropped ? ` · ${status.dropped} trimmed` : "";
    return `Recording · ${status.records} events${trimmed}`;
  }
  if (status.records > 0) return `Stopped · ${status.records} events ready to export`;
  return "Not recording";
}

function setActionDisabled(panel: HTMLElement, action: string, disabled: boolean): void {
  const button = panel.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  if (button && button.disabled !== disabled) button.disabled = disabled;
}

function statusBodyHtml(state: RunState): string {
  switch (state.status) {
    case "idle":
      return ideaFormHtml(state);
    case "inserting":
    case "sending":
    case "streaming":
    case "cooldown":
      return "";
    case "awaiting_user":
      if (state.phase === "testing") return testingHtml(state);
      return state.phase === "plan_ready" ? planReadyHtml(state) : needsInputHtml(state);
    case "paused":
    case "error":
      return pausedHtml(state);
    case "complete":
      return completeHtml(state);
    default:
      return "";
  }
}

function automationControlsHtml(state: RunState): string {
  const queue = queuedMessages(state);
  const pending = state.pendingQueuedUserText;
  if (!canQueueNext(state) && queue.length === 0 && !pending) return "";
  const delivery = pending
    ? `<p class="cfpt-note"><strong>Delivery pending:</strong> ${esc(pending)}</p>${queueResolutionHtml(state)}`
    : "";
  return detailHtml(
    "queue",
    `Message queue · ${queue.length + Number(Boolean(pending))}`,
    delivery + queueControlsHtml(queue, canQueueNext(state)),
  );
}

function queueResolutionHtml(state: RunState): string {
  if (!canResolvePendingQueue(state)) return "";
  return `<p class="cfpt-note">Check the chat before choosing whether this message was delivered.</p>
    <button class="cfpt-btn" type="button" data-action="queue-delivered">Already sent</button>
    <button class="cfpt-btn" type="button" data-action="queue-retry">Return to queue</button>`;
}

function checkpointLink(value: string): string {
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      url.hostname === "github.com" &&
      !url.username &&
      !url.password
    ) {
      return `<a class="cfpt-link" href="${esc(url.href)}" target="_blank" rel="noreferrer noopener">${esc(value)}</a>`;
    }
  } catch {
    // Unverified or malformed URLs are displayed as text, never as clickable links.
  }
  return esc(value);
}

function checkpointHtml(state: RunState): string {
  if (!state.repo) return "";
  const queueDepth = queuedMessages(state).length;
  const marker = state.lastMarker?.status ? markerLabel(state.lastMarker.status) : "None";
  const item = state.lastMarker?.item ?? "None";
  const lifecycle = state.lastLifecycleSignal ? lifecycleLabel(state.lastLifecycleSignal) : "None";
  const metadata = state.lastMarker;
  const links = [
    ["Issue", metadata?.issue],
    ["PR", metadata?.pr],
    ["Actions", metadata?.actions],
    ["Reference", metadata?.url],
  ]
    .filter((entry) => Boolean(entry[1]))
    .map(([label, url]) => `<p class="cfpt-note">${label}: ${checkpointLink(url ?? "")}</p>`)
    .join("");
  return `
    <div class="cfpt-field" data-ref="checkpoint">
      <strong>Ultra Code checkpoint</strong>
      <p class="cfpt-note">Repo: ${esc(state.repo)}</p>
      <p class="cfpt-note">Phase: ${esc(phaseLabel(state.phase))} · Item: ${esc(item)} · Marker: ${esc(marker)}</p>
      <p class="cfpt-note">Queue: ${queueDepth} · Last lifecycle: ${esc(lifecycle)}</p>
      <p class="cfpt-note">Branch: ${esc(metadata?.branch ?? "Unknown")}</p>
      <p class="cfpt-note">CI (reported): ${esc(metadata?.ci ?? "Unknown")}</p>
      ${metadata?.checks ? `<p class="cfpt-note">Checks: ${esc(metadata.checks)}</p>` : ""}
      ${links}
    </div>
  `;
}

function diagnosticsHtml(): string {
  return `
    <div class="cfpt-field">
      <strong>State diagnostics</strong>
      <p class="cfpt-note" data-ref="diagnostics-status"></p>
      <button class="cfpt-btn" type="button" data-action="diagnostics-start">Start recording</button>
      <button class="cfpt-btn" type="button" data-action="diagnostics-stop">Stop recording</button>
      <button class="cfpt-btn" type="button" data-action="diagnostics-export">Export JSON</button>
      <p class="cfpt-note">Captures page, DOM, lifecycle, extension state, and redacted network structure. It does not save chat text, typed prompts, cookies, OAuth data, or authorization headers.</p>
    </div>
  `;
}

function queueControlsHtml(queue: string[], allowAdd: boolean): string {
  const items = queue
    .map(
      (message, index) => `
        <div class="cfpt-field" data-ref="queue-item" data-index="${index}">
          <p class="cfpt-note"><strong>${index + 1}.</strong> ${esc(message)}</p>
          <button class="cfpt-btn" type="button" data-action="queue-up" data-index="${index}" ${index === 0 ? "disabled" : ""}>Move up</button>
          <button class="cfpt-btn" type="button" data-action="queue-down" data-index="${index}" ${index === queue.length - 1 ? "disabled" : ""}>Move down</button>
          <button class="cfpt-btn" type="button" data-action="queue-remove" data-index="${index}">Remove</button>
        </div>`,
    )
    .join("");
  return `
    <div class="cfpt-field">
      <p class="cfpt-note">Write in chat, then queue the draft for the next safe turn. Send attachments directly in chat.</p>
      ${items}
      ${allowAdd ? '<button class="cfpt-btn cfpt-btn-primary" type="button" data-action="savequeue">Queue chat draft</button>' : ""}
      ${queue.length > 0 ? '<button class="cfpt-btn" type="button" data-action="clearqueue">Clear all</button>' : ""}
      <p class="cfpt-note" data-ref="queue-save-status" role="status"></p>
    </div>`;
}

function conversationContextHtml(state: RunState): string {
  const lastUser = state.lastUserText?.trim();
  if (!lastUser) return "";
  return `
    <div class="cfpt-field" data-ref="conversation-context">
      <strong>Last user message</strong>
      <p class="cfpt-message-preview">${esc(lastUser)}</p>
    </div>
  `;
}

function passiveHtml(state: RunState): string {
  return `
    <h3>Active in another tab</h3>
    <p class="cfpt-note">Another ChatGPT tab currently owns this conversation. This tab is read-only and will take over automatically if the other tab closes or stops responding.</p>
    <p class="cfpt-note">Current state: ${esc(phaseLabel(state.phase))} · ${esc(
      statusLabel(state.status),
    )}</p>
  `;
}

function ideaFormHtml(state: RunState): string {
  const repoField = state.repo
    ? `<div class="cfpt-field">
         <label>Project repository</label>
         <input type="text" data-ref="reponame" value="${esc(state.repo)}" readonly />
         <p class="cfpt-note">Chat FreePT keeps this repository with the project while it runs.</p>
       </div>`
    : `<div class="cfpt-field">
         <label>GitHub repository</label>
         <input type="text" data-ref="reponame" value="${esc(state.repoName)}" placeholder="owner/repo or https://github.com/owner/repo" />
         <p class="cfpt-note">Need a new one? <a class="cfpt-link" href="https://github.com/new" target="_blank" rel="noreferrer noopener">Create a private repository on GitHub</a>, then paste its owner/name or URL here.</p>
         <p class="cfpt-note" data-ref="repo-error"></p>
       </div>`;

  return `
    <h3>What should ChatGPT build for you?</h3>
    ${repoField}
    <div class="cfpt-field">
      <label for="cfpt-project-idea">Describe your project</label>
      <textarea id="cfpt-project-idea" data-ref="idea" rows="3" placeholder="What should ChatGPT build?">${esc(state.idea)}</textarea>
    </div>
    <p class="cfpt-note">Start or resume here, or send a plain-text brief in chat after choosing a repository. Existing conversations retain their project context. Attachments stay in native chat.</p>
    <p class="cfpt-note" data-ref="brief-error" role="status"></p>
    <button class="cfpt-btn" type="button" data-action="setup-open">Repository setup</button>
    <button class="cfpt-btn cfpt-btn-primary" type="button" data-action="start">Start / resume project</button>
  `;
}

function runningHtml(state: RunState): string {
  const sendNow =
    state.status === "cooldown"
      ? '<button class="cfpt-btn" type="button" data-action="sendnow">Send now</button>'
      : "";
  return `
    <div class="cfpt-runbar">
      <div class="cfpt-status-line"><span class="cfpt-spinner"></span>
        <strong data-ref="statusline">${esc(statusLabel(state.status))}</strong>
      </div>
      <div class="cfpt-run-actions">
        ${sendNow}
        <button class="cfpt-btn" type="button" data-action="pause">Pause</button>
        <button class="cfpt-btn cfpt-btn-danger" type="button" data-action="stop">Stop</button>
      </div>
    </div>
  `;
}

function activityHtml(): string {
  return '<div class="cfpt-counters" data-ref="counters"></div><div class="cfpt-log" data-ref="log"></div>';
}

function planReadyHtml(state: RunState): string {
  return `
    <h3>Master plan ready</h3>
    <p class="cfpt-note">${esc(state.planSummary ?? "The recorded plan is ready.")}</p>
    ${repoLine(state)}
    <p class="cfpt-note">Development starts automatically.</p>
    <button class="cfpt-btn cfpt-btn-danger" data-action="stop">Stop</button>
  `;
}

function needsInputHtml(state: RunState): string {
  return `
    <h3>ChatGPT needs your input</h3>
    <p class="cfpt-note">${esc(state.pauseReason ?? "See the conversation for the question.")}</p>
    <p class="cfpt-note">Use the chat composer to reply, including any files or images.</p>
    <button class="cfpt-btn cfpt-btn-primary" type="button" data-action="reply">Reply in chat</button>
    <button class="cfpt-btn" data-action="resume">Resume / re-check chat</button>
    <button class="cfpt-btn cfpt-btn-danger" data-action="stop">Stop</button>
  `;
}

function testingHtml(state: RunState): string {
  return `
    <h3>Ready for testing</h3>
    <p class="cfpt-note">${esc(state.pauseReason ?? "The project is ready for your validation.")}</p>
    ${repoLine(state)}
    <p class="cfpt-note">Send test results or requested changes using the chat composer.</p>
    <button class="cfpt-btn cfpt-btn-primary" type="button" data-action="reply">Reply in chat</button>
    <button class="cfpt-btn" data-action="resume">Resume / re-check chat</button>
    <button class="cfpt-btn cfpt-btn-danger" data-action="stop">Stop</button>
  `;
}

function pausedHtml(state: RunState): string {
  const handoff =
    state.errorCode === "conversation-full"
      ? '<button class="cfpt-btn" data-action="copyhandoff">Copy handoff prompt for a new chat</button>'
      : "";
  return `
    <h3>${state.status === "error" ? "Paused on a problem" : "Paused"}</h3>
    <p class="cfpt-note">${esc(state.pauseReason ?? "")}</p>
    ${detailHtml("activity", "Activity", '<div class="cfpt-log" data-ref="log"></div>')}
    ${handoff}
    <button class="cfpt-btn cfpt-btn-primary" data-action="resume">Resume</button>
    <button class="cfpt-btn cfpt-btn-danger" data-action="stop">Stop</button>
  `;
}

function completeHtml(state: RunState): string {
  return `
    <h3>Development complete</h3>
    ${repoLine(state)}
    <p class="cfpt-note">ChatGPT reports the project is done — verify it at the repo.</p>
    <button class="cfpt-btn cfpt-btn-primary" data-action="newproject">New project</button>
  `;
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case "idle":
      return "Ready";
    case "planning":
      return "Planning";
    case "plan_ready":
      return "Plan ready";
    case "developing":
      return "Developing";
    case "testing":
      return "Testing";
    case "complete":
      return "Complete";
    case "stopped":
      return "Stopped";
    default:
      return humanizeToken(phase);
  }
}

function repoLine(state: RunState): string {
  if (!state.repo) return "";
  return `<p class="cfpt-note">Repo: <a class="cfpt-link" href="https://github.com/${esc(
    state.repo,
  )}" target="_blank" rel="noreferrer noopener">${esc(state.repo)}</a></p>`;
}
