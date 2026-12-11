const CONV_RE = /\/c\/([0-9a-f-]{20,})/i;
const POLL_MS = 500;

/** Start a fresh conversation in the same Project or custom GPT. */
export function freshConversationUrl(href: string): string {
  const url = new URL(href);
  const scope = /^\/g\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
  if (!scope) return `${url.origin}/`;
  const suffix = scope.startsWith("g-p-") ? "/project" : "";
  return `${url.origin}/g/${scope}${suffix}`;
}

export interface RolloverBinding {
  pendingId: string;
  sourceId: string;
  scope: string;
  repo: string;
  stage?: "preparing" | "ready";
  sourceUpdatedAt?: number;
}

function validRolloverStage(binding: Partial<RolloverBinding>): boolean {
  if (binding.stage === undefined || binding.stage === "ready") return true;
  return binding.stage === "preparing" && Number.isFinite(binding.sourceUpdatedAt);
}

/** Unscoped legacy pointers are retained in storage but cannot authorize a handoff. */
export function parseRolloverBinding(raw: string | null): RolloverBinding | null {
  if (!raw) return null;
  try {
    const binding = JSON.parse(raw) as Partial<RolloverBinding> | null;
    if (!binding || typeof binding !== "object") return null;
    if (typeof binding.pendingId !== "string" || !binding.pendingId.startsWith("pending:")) {
      return null;
    }
    if (typeof binding.sourceId !== "string" || !binding.sourceId) return null;
    if (typeof binding.scope !== "string" || typeof binding.repo !== "string" || !binding.repo) {
      return null;
    }
    return validRolloverStage(binding) ? (binding as RolloverBinding) : null;
  } catch {
    return null;
  }
}

/** A source revisit or foreign Project must never consume the pending checkpoint. */
export function matchesRolloverScope(binding: RolloverBinding, href: string): boolean {
  if (binding.stage === "preparing") return false;
  const sameScope = freshConversationUrl(href) === binding.scope;
  return sameScope && conversationIdFromUrl(href) !== binding.sourceId;
}

export function conversationIdFromUrl(href: string): string | null {
  return CONV_RE.exec(href)?.[1] ?? null;
}

/**
 * The page's React router calls the page-world History object, which an isolated-world
 * content script cannot patch — so navigation is detected by polling location plus the
 * events that do cross worlds.
 */
export function watchNavigation(onChange: (href: string) => void): () => void {
  let last = location.href;
  const check = (): void => {
    if (location.href !== last) {
      last = location.href;
      onChange(last);
    }
  };
  const timer = setInterval(check, POLL_MS);
  window.addEventListener("popstate", check);
  window.addEventListener("hashchange", check);
  return () => {
    clearInterval(timer);
    window.removeEventListener("popstate", check);
    window.removeEventListener("hashchange", check);
  };
}

type NavigationQueue = ((href: string) => Promise<void>) & {
  enqueue: (task: () => Promise<void>) => Promise<void>;
};

/** Serialize route changes, skipping queued routes that are no longer displayed. */
export function serializeNavigation(
  navigate: (href: string) => Promise<void>,
  currentHref: () => string = () => location.href,
): NavigationQueue {
  let queue = Promise.resolve();
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  };
  const change = (href: string): Promise<void> =>
    enqueue(async () => {
      if (href === currentHref()) await navigate(href);
    });
  return Object.assign(change, { enqueue });
}
