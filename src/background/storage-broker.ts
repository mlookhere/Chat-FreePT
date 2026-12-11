/** Extension-only storage RPC for content scripts without a chrome.storage namespace. */
export interface StorageRequest {
  type: "cfpt-storage";
  area: "local" | "sync";
  operation: "get" | "set" | "remove";
  payload: string | string[] | Record<string, unknown>;
}

export interface StorageResponse {
  ok: boolean;
  value?: Record<string, unknown>;
  error?: string;
}

function allowedSender(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "chatgpt.com" || parsed.hostname === "chat.openai.com")
    );
  } catch {
    return false;
  }
}

function requestKeys(request: Partial<StorageRequest>): unknown[] {
  const payload = request.payload;
  if (request.operation === "set") {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    return Object.keys(payload);
  }
  return Array.isArray(payload) ? payload : [payload];
}

function allowedKey(area: StorageRequest["area"], key: unknown): boolean {
  return (
    typeof key === "string" &&
    key.startsWith("cfpt:") &&
    key.length <= 230 &&
    (area === "local" || key === "cfpt:settings")
  );
}

export function validStorageRequest(value: unknown, senderUrl: string): value is StorageRequest {
  if (!allowedSender(senderUrl) || !value || typeof value !== "object") return false;
  const request = value as Partial<StorageRequest>;
  if (request.type !== "cfpt-storage") return false;
  if (request.area !== "local" && request.area !== "sync") return false;
  if (request.operation !== "get" && request.operation !== "set" && request.operation !== "remove")
    return false;
  if (request.area === "sync" && request.operation === "remove") return false;

  const keys = requestKeys(request);
  return (
    keys.length > 0 && keys.length <= 50 && keys.every((key) => allowedKey(request.area!, key))
  );
}

export async function handleStorageRequest(
  message: unknown,
  senderUrl: string,
): Promise<StorageResponse> {
  if (!validStorageRequest(message, senderUrl))
    return { ok: false, error: "invalid storage request" };
  try {
    const store = chrome.storage?.[message.area];
    if (!store) return { ok: false, error: "browser storage unavailable" };
    if (message.operation === "get") {
      const value = await store.get(message.payload as string | string[]);
      return { ok: true, value };
    }
    if (message.operation === "set") {
      await store.set(message.payload as Record<string, unknown>);
    } else {
      await store.remove(message.payload as string | string[]);
    }
    return { ok: true, value: {} };
  } catch {
    return { ok: false, error: "storage operation failed" };
  }
}

interface TabLockRequest {
  type: "cfpt-tab-lock";
  operation: "acquire" | "heartbeat" | "release" | "save" | "adopt" | "rollover";
  snapshot?: { v: number; conversationId: string };
  conversationId: string;
  nonce: string;
}

interface TabLockResponse {
  ok: boolean;
  owned?: boolean;
  error?: string;
}

interface TabLock {
  nonce: string;
  at: number;
}

const LOCK_STALE_MS = 15000;
let lockQueue = Promise.resolve();

function validTabLockRequest(value: unknown, senderUrl: string): value is TabLockRequest {
  if (!allowedSender(senderUrl) || !value || typeof value !== "object") return false;
  const request = value as Partial<TabLockRequest>;
  return (
    request.type === "cfpt-tab-lock" &&
    ["acquire", "heartbeat", "release", "save", "adopt", "rollover"].includes(
      request.operation ?? "",
    ) &&
    typeof request.conversationId === "string" &&
    request.conversationId.length > 0 &&
    request.conversationId.length <= 200 &&
    typeof request.nonce === "string" &&
    request.nonce.length > 0 &&
    request.nonce.length <= 100 &&
    validLockSnapshot(request)
  );
}

function validLockSnapshot(request: Partial<TabLockRequest>): boolean {
  if (!["save", "adopt", "rollover"].includes(request.operation ?? "")) return true;
  const snapshot = request.snapshot;
  if (snapshot?.v !== 1 || typeof snapshot.conversationId !== "string") return false;
  const destination = snapshot.conversationId;
  if (request.operation === "save") return destination === request.conversationId;
  if (!destination || destination.length > 200 || destination === request.conversationId) {
    return false;
  }
  if (request.operation === "rollover") return destination.startsWith("pending:");
  return (
    Boolean(request.conversationId?.startsWith("pending:")) && !destination.startsWith("pending:")
  );
}

/** Serialize read/modify/write in the single extension worker; ownership stays durable. */
export async function handleTabLockRequest(
  message: unknown,
  senderUrl: string,
): Promise<TabLockResponse> {
  if (!validTabLockRequest(message, senderUrl)) {
    return { ok: false, error: "invalid tab lock request" };
  }
  const result = lockQueue.then(() => applyTabLock(message));
  lockQueue = result.then(
    () => undefined,
    () => undefined,
  );
  try {
    return { ok: true, owned: await result };
  } catch {
    return { ok: false, error: "tab lock operation failed" };
  }
}

async function applyTabLock(request: TabLockRequest): Promise<boolean> {
  const key = `cfpt:lock:${request.conversationId}`;
  const store = chrome.storage.local;
  const found = await store.get(key);
  const lock = found[key] as TabLock | undefined;
  const owned = lock?.nonce === request.nonce;
  if (request.operation === "release") {
    if (owned) await store.remove(key);
    return false;
  }
  if (request.operation !== "acquire" && !owned) return false;
  if (request.operation === "adopt" || request.operation === "rollover") {
    return transferOwnedRun(request);
  }
  if (lock && !owned && Date.now() - lock.at < LOCK_STALE_MS) return false;
  const updates: Record<string, unknown> = {
    [key]: { nonce: request.nonce, at: Date.now() } satisfies TabLock,
  };
  if (request.operation === "save") {
    updates[`cfpt:run:${request.conversationId}`] = request.snapshot;
  }
  await store.set(updates);
  return true;
}

/** Create a destination under the source owner's serialized authorization. */
async function transferOwnedRun(request: TabLockRequest): Promise<boolean> {
  const snapshot = request.snapshot!;
  const store = chrome.storage.local;
  const destination = `cfpt:run:${snapshot.conversationId}`;
  const destinationLock = `cfpt:lock:${snapshot.conversationId}`;
  const found = await store.get([destination, destinationLock]);
  const lock = found[destinationLock] as TabLock | undefined;
  if (found[destination] || (lock && lock.nonce !== request.nonce)) return false;

  if (request.operation === "rollover") {
    if (lock) return false;
    const sourceLock = `cfpt:lock:${request.conversationId}`;
    await store.set({
      [destination]: snapshot,
      [sourceLock]: { nonce: request.nonce, at: Date.now() } satisfies TabLock,
    });
    return true;
  }

  await store.set({
    [destination]: snapshot,
    [destinationLock]: { nonce: request.nonce, at: Date.now() } satisfies TabLock,
  });
  await store.remove([`cfpt:run:${request.conversationId}`, `cfpt:lock:${request.conversationId}`]);
  return true;
}
