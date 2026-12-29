import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { SharedSpaceError, type SharedSpaceMessage, type SharedSpaceStore, type SharedSpaceUpload } from "./shared-space-store.js";

export const SHARED_SPACE_CHUNK_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNAL_LIMIT = 96 * 1024;

type Client = { id: string; deviceId: string; name: string; socket: WebSocket; authorized: () => boolean; alive: boolean };
export type SharedSpacePeer = { id: string; deviceId: string; name: string };

/** The hub only routes authorized signaling and message notices. Content is persisted first. */
export class SharedSpaceHub {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: SIGNAL_LIMIT, perMessageDeflate: false });
  private readonly clients = new Map<string, Client>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly pendingUploads = new Set<Promise<unknown>>();

  constructor(private readonly store: SharedSpaceStore, private readonly directory: string) {
    this.timer = setInterval(() => {
      for (const client of this.clients.values()) {
        if (!client.authorized() || !client.alive) { client.socket.terminate(); continue; }
        client.alive = false;
        if (client.socket.readyState === WebSocket.OPEN) client.socket.ping();
      }
    }, 25_000);
    this.timer.unref?.();
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, deviceId: string, name: string, authorized: () => boolean): void {
    if (this.stopped || !authorized()) { socket.destroy(); return; }
    this.store.touchDevice(deviceId, name);
    this.server.handleUpgrade(request, socket, head, (connection) => {
      if (!authorized()) { connection.close(1008, "authorization expired"); return; }
      const client: Client = { id: randomUUID(), deviceId, name, socket: connection, authorized, alive: true };
      this.clients.set(client.id, client);
      connection.on("pong", () => { client.alive = true; });
      connection.on("error", () => { /* close performs cleanup */ });
      connection.on("close", () => { this.clients.delete(client.id); this.broadcastPeers(); });
      connection.on("message", (data, binary) => {
        if (binary || !authorized()) { connection.close(1008, "authorization expired or invalid message"); return; }
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { return; }
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const record = value as Record<string, unknown>;
        if (record.type !== "signal" || typeof record.to !== "string" || !validSignal(record.signal)) return;
        const target = this.clients.get(record.to);
        if (!target || target.id === client.id || !target.authorized()) return;
        this.send(target, { type: "signal", from: client.id, signal: record.signal });
      });
      this.send(client, { type: "welcome", peerId: client.id, peers: this.peers() });
      this.broadcastPeers();
    });
  }

  peers(): SharedSpacePeer[] {
    return [...this.clients.values()].filter((client) => client.socket.readyState === WebSocket.OPEN && client.authorized())
      .map(({ id, deviceId, name }) => ({ id, deviceId, name }));
  }

  announceMessage(message: SharedSpaceMessage): void {
    for (const client of this.clients.values()) {
      if (message.recipientId === null || client.deviceId === message.senderId || client.deviceId === message.recipientId) {
        this.send(client, { type: "message", id: message.id, senderId: message.senderId });
      }
    }
  }

  announceVisibility(id: string, deviceId: string): void {
    for (const client of this.clients.values()) {
      if (client.deviceId === deviceId) this.send(client, { type: "message", id });
    }
  }

  announceReceipt(message: SharedSpaceMessage): void {
    for (const client of this.clients.values()) {
      if (client.deviceId === message.senderId) this.send(client, { type: "receipt", id: message.id });
    }
  }

  revalidate(): void {
    for (const client of this.clients.values()) if (!client.authorized()) client.socket.close(1008, "authorization revoked");
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const client of this.clients.values()) client.socket.terminate();
    this.clients.clear();
    this.server.close();
    await Promise.allSettled([...this.pendingUploads]);
  }

  private broadcastPeers(): void {
    const peers = this.peers();
    for (const client of this.clients.values()) this.send(client, { type: "peers", peers });
  }

  private send(client: Client, payload: unknown): void {
    if (!client.authorized()) { client.socket.close(1008, "authorization revoked"); return; }
    if (client.socket.readyState !== WebSocket.OPEN) return;
    if (client.socket.bufferedAmount > 1024 * 1024) { client.socket.close(1013, "client too slow"); return; }
    try { client.socket.send(JSON.stringify(payload)); } catch { client.socket.terminate(); }
  }

  async uploadStatus(id: string, owner: string): Promise<SharedSpaceUpload & { offset: number }> {
    const upload = this.requireUpload(id, owner);
    const blobExists = await existingPath(this.blobPath(id));
    if (upload.status === "complete" && !blobExists) throw new SharedSpaceError(409, "已保存的附件文件不可用。");
    const path = blobExists ? this.blobPath(id) : this.partPath(id);
    const offset = await fileSize(path);
    if (offset > upload.size) throw new SharedSpaceError(409, "上传文件状态异常，请联系管理员检查。");
    return { ...upload, offset };
  }

  async appendUpload(id: string, owner: string, offset: number, bytes: Buffer, authorized: () => boolean): Promise<SharedSpaceUpload & { offset: number }> {
    if (!Number.isSafeInteger(offset) || offset < 0 || bytes.length < 1 || bytes.length > SHARED_SPACE_CHUNK_BYTES) throw new SharedSpaceError(400, "上传分片无效。");
    return this.withUploadLock(id, async (checkLock) => {
      checkLock();
      if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
      const upload = this.requireUpload(id, owner);
      if (upload.status !== "uploading" || await existingPath(this.blobPath(id))) throw new SharedSpaceError(409, "附件已上传，请读取当前进度。");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const path = this.partPath(id);
      let handle;
      try { handle = await open(path, fsConstants.O_RDWR | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), 0o600); }
      catch { throw new SharedSpaceError(500, "无法打开共享空间附件。"); }
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== offset || offset + bytes.length > upload.size) throw new SharedSpaceError(409, "上传进度已变化，请读取进度后重试。");
        let written = 0;
        try {
          while (written < bytes.length) {
            if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
            const result = await handle.write(bytes, written, bytes.length - written, offset + written);
            if (!result.bytesWritten) throw new Error("short write");
            written += result.bytesWritten;
          }
          await handle.sync();
          checkLock();
          if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        } catch (error) {
          try { checkLock(); await handle.truncate(offset); } catch { /* A new owner may already be writing. */ }
          throw error;
        }
      } finally { await handle.close(); }
      return { ...upload, offset: offset + bytes.length };
    });
  }

  async completeUpload(id: string, owner: string, authorized: () => boolean): Promise<SharedSpaceUpload & { offset: number }> {
    return this.withUploadLock(id, async (checkLock) => {
      checkLock();
      if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
      const upload = this.requireUpload(id, owner);
      if (upload.status === "complete") return this.uploadStatus(id, owner);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      let path = await existingPath(this.blobPath(id)) ? this.blobPath(id) : this.partPath(id);
      if (upload.size === 0 && !await existingPath(path)) {
        const handle = await open(path, "wx", 0o600);
        await handle.close();
      }
      if (await fileSize(path) !== upload.size) throw new SharedSpaceError(409, "附件尚未完整上传。");
      const hash = createHash("sha256");
      const reader = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stream = reader.createReadStream();
      for await (const chunk of stream) {
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        hash.update(chunk as Buffer);
      }
      if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
      checkLock();
      if (path !== this.blobPath(id)) { await rename(path, this.blobPath(id)); path = this.blobPath(id); }
      checkLock();
      const complete = this.store.completeUpload(id, owner, hash.digest("hex"));
      return { ...complete, offset: upload.size };
    });
  }

  async openAttachment(message: SharedSpaceMessage): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number }> {
    if (!message.attachment) throw new SharedSpaceError(404, "附件不存在。");
    const handle = await open(this.blobPath(message.attachment.id), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== message.attachment.size) throw new SharedSpaceError(409, "附件不可用或大小不匹配。");
      return { handle, size: info.size };
    } catch (error) { await handle.close(); throw error; }
  }

  /** Resolve only an authorized shared attachment; never accept a client-provided path. */
  async resolveAttachmentPath(message: SharedSpaceMessage, authorized: () => boolean): Promise<string> {
    if (!message.attachment) throw new SharedSpaceError(404, "附件不存在。");
    const path = this.blobPath(message.attachment.id);
    const { handle } = await this.openAttachment(message);
    try {
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
        hash.update(chunk as Buffer);
      }
      const [opened, current] = await Promise.all([handle.stat(), lstat(path)]);
      if (!current.isFile() || opened.dev !== current.dev || opened.ino !== current.ino
        || opened.size !== message.attachment.size || hash.digest("hex") !== message.attachment.sha256) {
        throw new SharedSpaceError(409, "共享附件已变化或不可用，请重新添加。");
      }
      if (!authorized()) throw new SharedSpaceError(401, "设备授权已失效。");
      return path;
    } finally { await handle.close(); }
  }

  private requireUpload(id: string, owner: string): SharedSpaceUpload {
    if (!UUID.test(id)) throw new SharedSpaceError(400, "上传编号无效。");
    const upload = this.store.getUpload(id, owner);
    if (!upload) throw new SharedSpaceError(404, "上传记录不存在。");
    return upload;
  }

  private partPath(id: string): string { if (!UUID.test(id)) throw new SharedSpaceError(400, "上传编号无效。"); return join(this.directory, `${id}.part`); }
  private blobPath(id: string): string { if (!UUID.test(id)) throw new SharedSpaceError(400, "附件编号无效。"); return join(this.directory, `${id}.blob`); }

  private async withUploadLock<T>(id: string, operation: (checkLock: () => void) => Promise<T>): Promise<T> {
    if (!UUID.test(id)) throw new SharedSpaceError(400, "上传编号无效。");
    if (this.stopped) throw new SharedSpaceError(503, "共享空间正在停止，请稍后重试。");
    const task = (async (): Promise<T> => {
      const token = randomUUID();
      if (!this.store.acquireUploadLock(id, token)) throw new SharedSpaceError(409, "该附件正在上传，请稍后重试。");
      let lost = false;
      const renew = (): void => {
        try { if (!this.store.renewUploadLock(id, token)) lost = true; } catch { lost = true; }
      };
      const checkLock = (): void => { renew(); if (lost) throw new SharedSpaceError(409, "附件上传状态已变化，请读取进度后重试。"); };
      const timer = setInterval(renew, 15_000);
      timer.unref?.();
      try { return await operation(checkLock); }
      finally { clearInterval(timer); this.store.releaseUploadLock(id, token); }
    })();
    this.pendingUploads.add(task);
    try { return await task; } finally { this.pendingUploads.delete(task); }
  }
}

export function validSharedSpaceId(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }

function validSignal(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.endOfCandidates === true) return true;
  if (record.description && typeof record.description === "object" && !Array.isArray(record.description)) {
    const description = record.description as Record<string, unknown>;
    return (description.type === "offer" || description.type === "answer") && typeof description.sdp === "string" && description.sdp.length <= 80_000;
  }
  if (record.candidate && typeof record.candidate === "object" && !Array.isArray(record.candidate)) {
    const candidate = record.candidate as Record<string, unknown>;
    return typeof candidate.candidate === "string" && candidate.candidate.length <= 8_000
      && (candidate.sdpMid == null || (typeof candidate.sdpMid === "string" && candidate.sdpMid.length <= 256))
      && (candidate.sdpMLineIndex == null || (Number.isSafeInteger(candidate.sdpMLineIndex) && Number(candidate.sdpMLineIndex) >= 0));
  }
  return false;
}

async function existingPath(path: string): Promise<boolean> {
  try { const info = await lstat(path); if (!info.isFile()) throw new SharedSpaceError(409, "附件存储状态无效。"); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
async function fileSize(path: string): Promise<number> {
  try { const info = await lstat(path); if (!info.isFile()) throw new SharedSpaceError(409, "附件存储状态无效。"); return info.size; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
}

/** coturn's time-limited shared-secret credentials are generated only for authenticated devices. */
export function sharedSpaceIceServers(deviceId: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): { iceServers: RTCIceServer[]; turnConfigured: boolean } {
  const split = (value: string | undefined): string[] => (value ?? "").split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);
  const stun = split(env.BRIDGE_SHARED_SPACE_STUN_URLS).filter((url) => /^stuns?:[^\s]+$/i.test(url));
  const turn = split(env.BRIDGE_SHARED_SPACE_TURN_URLS).filter((url) => /^turns?:[^\s]+$/i.test(url));
  const iceServers: RTCIceServer[] = [];
  if (stun.length) iceServers.push({ urls: stun });
  const secret = env.BRIDGE_SHARED_SPACE_TURN_SECRET?.trim();
  const user = env.BRIDGE_SHARED_SPACE_TURN_USERNAME?.trim();
  const password = env.BRIDGE_SHARED_SPACE_TURN_PASSWORD?.trim();
  if (turn.length && secret) {
    const username = `${Math.floor(now / 1000) + 3600}:${deviceId}`;
    iceServers.push({ urls: turn, username, credential: createHmac("sha1", secret).update(username).digest("base64") });
  } else if (turn.length && user && password) {
    iceServers.push({ urls: turn, username: user, credential: password });
  }
  return { iceServers, turnConfigured: turn.length > 0 && Boolean(secret || (user && password)) };
}
