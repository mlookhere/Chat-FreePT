import { afterEach, describe, expect, it } from "vitest";
import {
  completedCheckpoint,
  lastAssistantMessage,
  lastBoundUserMessage,
  lastMessageRole,
  latestRepository,
} from "../src/content/transcript";
import { newRunState, reduce } from "../src/common/state-machine";
import { DEFAULT_SETTINGS } from "../src/common/types";

const markerText = [
  "CHATFREEPT_STATUS: Continue",
  "V: 1",
  "PHASE: Developing",
  "REPO: owner/project",
  "ITEM: Composer",
  "NOTE: Work remains",
  "BRANCH: work/1-composer",
  "CI: Running",
].join("\n");

function fixture(): void {
  document.body.innerHTML = `
    <main data-app-shell-active-page="true">
      <div data-rail-chat-transcript="true" data-chatgpt-conversation-selection-target="c1">
        <div data-turn-key="turn-1">
          <div data-user-message-bubble>Continue</div>
          <div data-talvt-turn-state="complete">
            <div data-chatgpt-assistant-response>
              <div data-code-block-source><code></code></div>
            </div>
          </div>
        </div>
      </div>
    </main>`;
  document.querySelector("code")!.textContent = markerText;
}

afterEach(() => document.body.replaceChildren());

describe("native user turn identity", () => {
  it("requires the selected conversation and a stable turn key", () => {
    fixture();
    expect(lastBoundUserMessage("c1")).toEqual({ key: "turn:turn-1", text: "Continue" });
    expect(lastBoundUserMessage("c2")).toBeNull();
    document.querySelector("[data-turn-key]")?.removeAttribute("data-turn-key");
    expect(lastBoundUserMessage("c1")).toBeNull();
  });
});

describe("repository discovery", () => {
  it("reads a Testing block rendered as ordinary pre/code", () => {
    fixture();
    const source = document.querySelector("[data-code-block-source]")!;
    source.outerHTML = '<pre><code class="language-chatfreept"></code></pre>';
    document.querySelector("code")!.textContent = markerText
      .replace("Continue", "Testing")
      .replace("Developing", "Testing")
      .replace("owner/project", "mlookhere/Chat-FreePT");
    expect(latestRepository("c1")).toBe("mlookhere/Chat-FreePT");
    expect(completedCheckpoint("c1")?.marker?.repo).toBe("mlookhere/Chat-FreePT");
  });

  it("uses the latest assistant protocol block, not later ordinary code or user text", () => {
    fixture();
    const root = document.querySelector("[data-rail-chat-transcript]")!;
    root.insertAdjacentHTML(
      "beforeend",
      '<div data-chatgpt-assistant-response><pre><code>ordinary code</code></pre></div>',
    );
    const bubble = document.createElement("div");
    bubble.setAttribute("data-user-message-bubble", "");
    bubble.textContent = markerText.replace("owner/project", "owner/wrong");
    root.append(bubble);
    expect(latestRepository("c1")).toBe("owner/project");
    expect(completedCheckpoint("c1")).toBeNull();
  });

  it("prefills from a legacy permanent route without restoring a checkpoint", () => {
    fixture();
    const original = location.href;
    const id = "12345678-1234-1234-1234-123456789abc";
    try {
      history.replaceState(null, "", "/c/" + id);
      document
        .querySelector("[data-rail-chat-transcript]")!
        .removeAttribute("data-chatgpt-conversation-selection-target");
      expect(latestRepository(id)).toBe("owner/project");
      expect(latestRepository("foreign")).toBeNull();
      expect(completedCheckpoint(id)).toBeNull();
    } finally {
      history.replaceState(null, "", original);
    }
  });

  it("rejects foreign or unfinished transcript evidence", () => {
    fixture();
    expect(latestRepository("c2")).toBeNull();
    document
      .querySelector("[data-talvt-turn-state]")!
      .setAttribute("data-talvt-turn-state", "streaming");
    expect(latestRepository("c1")).toBeNull();
  });

  it("does not fall back to an older repository when the newest marker is invalid", () => {
    fixture();
    const reply = document.createElement("div");
    reply.setAttribute("data-chatgpt-assistant-response", "");
    const code = document.createElement("pre");
    code.textContent = markerText.replace("owner/project", "not a repo");
    reply.append(code);
    document.querySelector("[data-rail-chat-transcript]")!.append(reply);
    expect(latestRepository("c1")).toBeNull();
  });
});

describe("saved conversation recovery", () => {
  it("reads the terminal native code block with stable turn identity", () => {
    fixture();
    expect(lastMessageRole()).toBe("assistant");
    expect(lastAssistantMessage()?.key).toBe("turn:turn-1");
    expect(completedCheckpoint("c1")?.marker).toMatchObject({
      repo: "owner/project",
      branch: "work/1-composer",
      ci: "Running",
    });
  });

  it("does not recover a different conversation or an unfinished turn", () => {
    fixture();
    expect(completedCheckpoint("c2")).toBeNull();
    document
      .querySelector("[data-talvt-turn-state]")
      ?.setAttribute("data-talvt-turn-state", "running");
    expect(completedCheckpoint("c1")).toBeNull();
  });

  it("never treats a later user-pasted marker as the completed assistant checkpoint", () => {
    fixture();
    const bubble = document.createElement("div");
    bubble.setAttribute("data-user-message-bubble", "");
    bubble.textContent = markerText;
    document.querySelector("[data-rail-chat-transcript]")?.append(bubble);
    expect(completedCheckpoint("c1")).toBeNull();
  });

  it("recovers a matching preselected repo but rejects a different repo", () => {
    fixture();
    const message = completedCheckpoint("c1")!;
    const event = {
      type: "RESTORE_CHECKPOINT" as const,
      marker: message.marker!,
      assistantKey: message.key,
    };
    const state = newRunState("c1", 1);
    const matching = reduce({ ...state, repoName: "owner/project" }, event, DEFAULT_SETTINGS);
    expect(matching.state.status).toBe("paused");
    const foreign = { ...state, repoName: "owner/other" };
    expect(reduce(foreign, event, DEFAULT_SETTINGS).state).toBe(foreign);
  });

  it("persists existing-conversation mode across initial prompt retry", () => {
    const started = reduce(
      newRunState("c1", 1),
      {
        type: "USER_START",
        idea: "Next section",
        repoMode: "existing",
        repoName: "owner/project",
        resumeExisting: true,
      },
      DEFAULT_SETTINGS,
    );
    expect(started.state).toMatchObject({
      phase: "developing",
      initialPlanPending: true,
      resumeExisting: true,
    });
    const paused = reduce(started.state, { type: "USER_PAUSE" }, DEFAULT_SETTINGS);
    const resumed = reduce(paused.state, { type: "USER_RESUME" }, DEFAULT_SETTINGS);
    expect(resumed.state.resumeExisting).toBe(true);
    expect(resumed.effects).toContainEqual({ do: "insertAndSend", kind: "plan" });
  });

  it("retries a failed checkpoint continuation without restarting the project", () => {
    fixture();
    const message = completedCheckpoint("c1")!;
    const restored = reduce(
      newRunState("c1", 1),
      { type: "RESTORE_CHECKPOINT", marker: message.marker!, assistantKey: message.key },
      DEFAULT_SETTINGS,
    ).state;
    const resumed = reduce(restored, { type: "USER_RESUME" }, DEFAULT_SETTINGS).state;
    const inserting = reduce(resumed, { type: "COOLDOWN_ELAPSED" }, DEFAULT_SETTINGS).state;
    const failed = reduce(
      inserting,
      { type: "INSERT_FAIL", detail: "incomplete insertion; draft preserved" },
      DEFAULT_SETTINGS,
    ).state;
    const retry = reduce(failed, { type: "USER_RESUME" }, DEFAULT_SETTINGS);
    expect(retry.state.status).toBe("cooldown");
    expect(retry.state.repo).toBe("owner/project");
    expect(retry.state.phase).toBe("developing");
  });

  it("restores the repository and checkpoint without sending until explicitly resumed", () => {
    fixture();
    const message = completedCheckpoint("c1")!;
    const event = {
      type: "RESTORE_CHECKPOINT" as const,
      marker: message.marker!,
      assistantKey: message.key,
    };
    const restored = reduce(newRunState("c1", 1), event, DEFAULT_SETTINGS);
    expect(restored.state).toMatchObject({
      repo: "owner/project",
      phase: "developing",
      status: "paused",
      lastProcessedAssistantKey: "turn:turn-1",
    });
    expect(restored.effects).toEqual([]);
    expect(reduce(restored.state, event, DEFAULT_SETTINGS).state).toBe(restored.state);
    const resumed = reduce(restored.state, { type: "USER_RESUME" }, DEFAULT_SETTINGS);
    expect(resumed.state.status).toBe("cooldown");
  });
});
