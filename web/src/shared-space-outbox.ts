import { getLocalDraftScope } from "./local-draft-scope.js";

export type SharedSpaceOutboxItem = {
  id: string;
  scope: string;
  recipientId: string | null;
  text: string;
  createdAt: number;
  file: Blob | null;
  fileName: string | null;
  fileMime: string | null;
};

const DB_NAME = "feishu-codex-bridge-shared-space";
const STORE = "outbox";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") { reject(new Error("本机存储不可用，无法保存待发送内容。")); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: "id" });
      store.createIndex("scope", "scope");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("本机存储不可用。"));
    request.onblocked = () => reject(new Error("本机存储被其他页面占用，请关闭旧页面后重试。"));
  });
}

export async function saveSharedSpaceOutboxBatch(items: SharedSpaceOutboxItem[]): Promise<void> {
  const scope = items[0]?.scope;
  if (!scope || items.some((item) => item.scope !== scope) || scope !== getLocalDraftScope()) throw new Error("Bridge 或设备已变化，请重新发送。");
  const db = await openDatabase();
  try {
    if (scope !== getLocalDraftScope()) throw new Error("Bridge 或设备已变化，请重新发送。");
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      for (const item of items) store.put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("无法保存待发送内容。"));
      tx.onabort = () => reject(tx.error ?? new Error("保存待发送内容已中断。"));
    });
  } finally { db.close(); }
}

export async function listSharedSpaceOutbox(scope: string): Promise<SharedSpaceOutboxItem[]> {
  if (!scope) return [];
  const db = await openDatabase();
  try {
    const items = await new Promise<SharedSpaceOutboxItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).index("scope").getAll(IDBKeyRange.only(scope));
      request.onsuccess = () => resolve(request.result as SharedSpaceOutboxItem[]);
      request.onerror = () => reject(request.error ?? new Error("无法读取待发送内容。"));
    });
    return items.filter((item) => item.scope === scope).sort((a, b) => a.createdAt - b.createdAt);
  } finally { db.close(); }
}

export async function removeSharedSpaceOutbox(scope: string, id: string): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const request = store.get(id);
      request.onsuccess = () => { if ((request.result as SharedSpaceOutboxItem | undefined)?.scope === scope) store.delete(id); };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("无法更新待发送内容。"));
      tx.onabort = () => reject(tx.error ?? new Error("更新待发送内容已中断。"));
    });
  } finally { db.close(); }
}

/** Called before the revoked device's authentication scope is reset. */
export async function clearSharedSpaceOutbox(scope: string | null): Promise<void> {
  if (!scope || typeof indexedDB === "undefined") return;
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const request = tx.objectStore(STORE).index("scope").openCursor(IDBKeyRange.only(scope));
      request.onsuccess = () => { const cursor = request.result; if (cursor) { cursor.delete(); cursor.continue(); } };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("无法清理共享空间草稿。"));
      tx.onabort = () => reject(tx.error ?? new Error("清理共享空间草稿已中断。"));
    });
  } finally { db.close(); }
}
