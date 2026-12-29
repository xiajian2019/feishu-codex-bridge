import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, opendir, readFile, realpath, rename, statfs, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

interface HostFileIdentity {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

export interface HostDiskFile {
  path: string;
  sizeBytes: number;
  modifiedAt: string;
  identity?: HostFileIdentity;
}

export interface HostDiskDeleteSelection {
  path: string;
  source: "current" | "previous";
  resultAt: string;
}

interface DeleteIntent {
  file: HostDiskFile;
  identity: HostFileIdentity;
  expiresAt: number;
  authorized: () => boolean;
}

export interface HostDiskSnapshot {
  version: 1;
  startedAt: string;
  finishedAt: string;
  minimumBytes: number;
  scannedFiles: number;
  matchedFiles: number;
  skipped: number;
  files: HostDiskFile[];
}

interface ScanRoot { path: string; excluded: string[] }
interface ScanProgress {
  state: "running" | "complete" | "cancelled" | "failed" | "interrupted";
  startedAt: string;
  minimumBytes: number;
  scannedFiles: number;
  matchedFiles: number;
  skipped: number;
  files?: HostDiskFile[];
  error?: string;
}

export class HostDiskError extends Error {
  constructor(message: string, public readonly statusCode = 400) { super(message); }
}

const MAX_RESULTS = 300;
const MIN_SIZE = 1024 * 1024;
const MAX_SIZE = 1024 ** 5;
const BATCH_SIZE = 32;
const DELETE_INTENT_TTL_MS = 120_000;
const MAX_DELETE_INTENTS = 100;

function fileIdentity(stat: BigIntStats): HostFileIdentity {
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}

function sameFileIdentity(a: HostFileIdentity, b: HostFileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function validIdentity(value: HostFileIdentity | undefined): boolean {
  return value === undefined || (value !== null && typeof value === "object"
    && [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].every((part) => typeof part === "string" && /^-?\d+$/.test(part)));
}

function validFile(file: HostDiskFile): boolean {
  return file && typeof file.path === "string" && typeof file.modifiedAt === "string"
    && Number.isFinite(file.sizeBytes) && file.sizeBytes >= 0 && validIdentity(file.identity);
}

function rankFile(results: HostDiskFile[], file: HostDiskFile): void {
  if (results.length === MAX_RESULTS && file.sizeBytes <= results[MAX_RESULTS - 1]!.sizeBytes) return;
  results.push(file);
  results.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
  if (results.length > MAX_RESULTS) results.pop();
}

function sameRecordedFile(file: HostDiskFile, selected: HostDiskFile, identity: HostFileIdentity): boolean {
  return file.path === selected.path && file.sizeBytes === selected.sizeBytes && file.modifiedAt === selected.modifiedAt
    && (!file.identity || sameFileIdentity(file.identity, identity));
}

function removeFileWithRm(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/rm", ["-rf", "--", path], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr?.resume();
    child.once("error", () => reject(new HostDiskError("无法启动删除命令。", 503)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new HostDiskError("删除命令失败，请检查主机权限后重试。", 503));
    });
  });
}

/** Only system-volume roots are supplied by production; overrides are for isolated tests. */
export class HostDiskManager {
  private readonly directory: string;
  private readonly textPath: string;
  private readonly roots: ScanRoot[];
  private readonly onBatchRead?: () => Promise<void>;
  private scan: ScanProgress | null = null;
  private scanFiles: HostDiskFile[] = [];
  private readonly deletedDuringScan = new Map<string, HostFileIdentity[]>();
  private readonly deleteIntents = new Map<string, DeleteIntent>();
  private readonly deletions = new Set<Promise<{ status: "deleted"; cacheUpdated: boolean }>>();
  private cacheWriteTail: Promise<void> = Promise.resolve();
  private controller: AbortController | null = null;
  private pending: Promise<void> | null = null;

  constructor(directory: string, roots?: ScanRoot[], options?: { onBatchRead?: () => Promise<void> }) {
    this.directory = resolve(directory);
    this.textPath = join(this.directory, "scan.txt");
    this.onBatchRead = options?.onBatchRead;
    this.roots = roots ?? (process.platform === "darwin"
      ? [
        { path: "/", excluded: ["/Volumes", "/System/Volumes"] },
        { path: "/System/Volumes/Data", excluded: ["/System/Volumes/Data/Volumes", "/System/Volumes/Data/System/Volumes"] },
      ]
      : [{ path: "/", excluded: ["/Volumes", "/mnt", "/media"] }]);
  }

  get hasActiveOperations(): boolean { return this.controller !== null || this.deletions.size > 0; }

  async status(): Promise<{ snapshot: HostDiskSnapshot | null; scan: ScanProgress | null; capacity: { totalBytes: number; availableBytes: number } | null; warning?: string }> {
    // Capture progress before awaiting disk I/O. If a scan completes while the
    // saved snapshot is being read, report it as running once more so callers
    // poll again instead of pairing "complete" with an older snapshot.
    let scan = this.scan ? {
      ...this.scan,
      ...(this.scan.state !== "complete" ? { files: this.scanFiles.map((file) => ({ ...file })) } : {}),
    } : null;
    let { snapshot, warning } = await this.readSnapshot();
    if (!scan) {
      const restored = await this.readScanText(snapshot).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") warning ??= "无法读取磁盘扫描记录 scan.txt。";
        return null;
      });
      if (this.scan) return this.status(); // A scan started while reading the file.
      if (restored) {
        this.scan = restored;
        this.scanFiles = restored.files;
        scan = { ...restored, files: [...restored.files] };
      }
    }
    let capacity: { totalBytes: number; availableBytes: number } | null = null;
    try {
      const fs = await statfs(this.roots[0]!.path);
      capacity = { totalBytes: fs.blocks * fs.bsize, availableBytes: fs.bavail * fs.bsize };
    } catch { /* Files may still be browsable when capacity is unavailable. */ }
    return { snapshot, scan, capacity, ...(warning ? { warning } : {}) };
  }

  private async readSnapshot(): Promise<{ snapshot: HostDiskSnapshot | null; warning?: string }> {
    let snapshot: HostDiskSnapshot | null = null;
    let warning: string | undefined;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.directory, "last-scan.json"), "utf8"));
      if (!parsed || typeof parsed !== "object") throw new Error("invalid snapshot");
      const candidate = parsed as HostDiskSnapshot;
      if (candidate.version !== 1 || typeof candidate.startedAt !== "string" || typeof candidate.finishedAt !== "string"
        || ![candidate.minimumBytes, candidate.scannedFiles, candidate.matchedFiles, candidate.skipped].every(Number.isSafeInteger)
        || !Array.isArray(candidate.files) || candidate.files.length > MAX_RESULTS
        || !candidate.files.every(validFile)) {
        throw new Error("invalid snapshot");
      }
      snapshot = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warning = "无法读取上次扫描结果，可以重新扫描。";
    }
    return { snapshot, ...(warning ? { warning } : {}) };
  }

  // One JSON object per line. A partial last write cannot invalidate earlier matches.
  private async readScanText(snapshot: HostDiskSnapshot | null) {
    const handle = await open(this.textPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const files: HostDiskFile[] = [];
    let scan: (ScanProgress & { files: HostDiskFile[] }) | null = null;
    try {
      const input = handle.createReadStream({ autoClose: false });
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line) continue;
        let row: Pick<ScanProgress, "startedAt" | "minimumBytes" | "scannedFiles" | "skipped"> & { file: HostDiskFile; deleted?: boolean };
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || !validFile(row.file) || !row.file.identity || typeof row.startedAt !== "string") continue;
        if (scan && row.startedAt !== scan.startedAt) continue;
        if (snapshot && row.startedAt <= snapshot.startedAt) return null;
        if (row.deleted) {
          const identity = row.file.identity;
          const index = files.findIndex(file => sameRecordedFile(file, row.file, identity));
          if (scan && index >= 0) { files.splice(index, 1); scan.matchedFiles--; }
          continue;
        }
        if (![row.minimumBytes, row.scannedFiles, row.skipped].every(Number.isSafeInteger)) continue;
        scan ??= { state: "interrupted", startedAt: row.startedAt, minimumBytes: row.minimumBytes,
          scannedFiles: 0, matchedFiles: 0, skipped: 0, files };
        scan.scannedFiles = row.scannedFiles;
        scan.skipped = row.skipped;
        scan.matchedFiles++;
        rankFile(files, row.file);
      }
      return scan;
    } finally { await handle.close(); }
  }

  private async appendScanText(text: string): Promise<void> {
    const handle = await open(this.textPath, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { await handle.appendFile(text); }
    finally { await handle.close(); }
  }

  start(minimumBytes: number, authorized: () => boolean): void {
    if (this.controller) throw new HostDiskError("磁盘扫描正在进行中。", 409);
    if (!Number.isSafeInteger(minimumBytes) || minimumBytes < MIN_SIZE || minimumBytes > MAX_SIZE) {
      throw new HostDiskError("文件大小阈值无效。", 400);
    }
    if (!authorized()) throw new HostDiskError("设备授权已失效。", 401);
    const controller = new AbortController();
    const progress: ScanProgress = { state: "running", startedAt: new Date().toISOString(), minimumBytes, scannedFiles: 0, matchedFiles: 0, skipped: 0 };
    this.controller = controller;
    this.scanFiles = [];
    this.deletedDuringScan.clear();
    this.scan = progress;
    this.pending = this.run(progress, controller.signal, authorized).catch(async (error: unknown) => {
      if (error instanceof HostDiskError && error.statusCode === 401 && progress.matchedFiles) {
        this.scanFiles = [];
        progress.matchedFiles = 0;
        await this.withCacheWrite(() => unlink(this.textPath)).catch(() => {});
      }
      if (controller.signal.aborted) progress.state = "cancelled";
      else {
        progress.state = "failed";
        progress.error = error instanceof HostDiskError ? error.message : "磁盘扫描失败，请检查主机权限。";
      }
    }).finally(() => { this.controller = null; this.pending = null; });
  }

  cancel(): void {
    if (!this.controller) throw new HostDiskError("当前没有正在进行的扫描。", 409);
    this.controller.abort();
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.pending;
    await Promise.allSettled([...this.deletions]);
    this.deleteIntents.clear();
  }

  async prepareDelete(selection: HostDiskDeleteSelection, authorized: () => boolean): Promise<{ token: string; expiresAt: number; legacySnapshot: boolean }> {
    if (!authorized()) throw new HostDiskError("设备授权已失效。", 401);
    if (!selection || typeof selection.path !== "string" || typeof selection.resultAt !== "string"
      || (selection.source !== "current" && selection.source !== "previous")) {
      throw new HostDiskError("文件选择无效，请刷新结果。", 400);
    }
    let file: HostDiskFile | undefined;
    if (selection.source === "current") {
      if (this.scan?.startedAt === selection.resultAt) {
        file = this.scanFiles.find((entry) => entry.path === selection.path);
      }
    } else {
      const { snapshot } = await this.readSnapshot();
      if (snapshot?.finishedAt === selection.resultAt) file = snapshot.files.find((entry) => entry.path === selection.path);
    }
    if (!file) throw new HostDiskError("文件不在当前扫描结果中，请刷新后重试。", 409);
    const selected = { ...file, ...(file.identity ? { identity: { ...file.identity } } : {}) };
    const current = await this.verifiedFile(selected.path);
    if (Number(current.stat.size) !== selected.sizeBytes || current.stat.mtime.toISOString() !== selected.modifiedAt
      || (selected.identity && !sameFileIdentity(selected.identity, current.identity))) {
      throw new HostDiskError("文件已变化或被替换，请重新扫描后重试。", 409);
    }
    if (!authorized()) throw new HostDiskError("设备授权已失效。", 401);
    const now = Date.now();
    for (const [token, value] of this.deleteIntents) if (value.expiresAt <= now) this.deleteIntents.delete(token);
    if (this.deleteIntents.size >= MAX_DELETE_INTENTS) this.deleteIntents.delete(this.deleteIntents.keys().next().value!);
    const token = randomUUID();
    const expiresAt = now + DELETE_INTENT_TTL_MS;
    this.deleteIntents.set(token, { file: selected, identity: current.identity, expiresAt, authorized });
    return { token, expiresAt, legacySnapshot: !selected.identity };
  }

  async deleteFile(token: string, authorized: () => boolean): Promise<{ status: "deleted"; cacheUpdated: boolean }> {
    const intent = this.deleteIntents.get(token);
    this.deleteIntents.delete(token);
    if (!intent || intent.expiresAt <= Date.now()) throw new HostDiskError("删除确认已失效，请重新选择文件。", 409);
    const operation = this.withCacheWrite(async () => {
      if (!authorized() || !intent.authorized()) throw new HostDiskError("设备授权已失效。", 401);
      const current = await this.verifiedFile(intent.file.path);
      if (!sameFileIdentity(intent.identity, current.identity)) throw new HostDiskError("文件已变化或被替换，请重新扫描后重试。", 409);
      if (!authorized() || !intent.authorized()) throw new HostDiskError("设备授权已失效。", 401);
      await removeFileWithRm(intent.file.path);
      try {
        await lstat(intent.file.path);
        throw new HostDiskError("删除命令已执行，但该路径仍存在或已被替换，请刷新核对。", 409);
      } catch (error) {
        if (error instanceof HostDiskError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new HostDiskError("删除命令已执行，但无法确认结果，请刷新核对。", 503);
      }
      if (this.controller) {
        const deleted = this.deletedDuringScan.get(intent.file.path) ?? [];
        deleted.push(intent.identity);
        this.deletedDuringScan.set(intent.file.path, deleted);
      }
      let removed = 0;
      for (let index = this.scanFiles.length - 1; index >= 0; index--) {
        if (sameRecordedFile(this.scanFiles[index]!, intent.file, intent.identity)) { this.scanFiles.splice(index, 1); removed++; }
      }
      if (removed && this.scan) this.scan.matchedFiles = Math.max(0, this.scan.matchedFiles - removed);
      const { snapshot, warning } = await this.readSnapshot();
      let cacheUpdated = !warning;
      const recordedAt = removed ? this.scan?.startedAt : !this.scan ? snapshot?.startedAt : null;
      if (recordedAt) {
        const row = { startedAt: recordedAt, deleted: true, file: { ...intent.file, identity: intent.identity } };
        // Start on a fresh line even if the last match was cut short by a restart.
        try { await this.appendScanText("\n" + JSON.stringify(row) + "\n"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") cacheUpdated = false; }
      }
      if (snapshot) {
        const remaining = snapshot.files.filter((entry) => !sameRecordedFile(entry, intent.file, intent.identity));
        if (remaining.length !== snapshot.files.length) {
          snapshot.matchedFiles = Math.max(remaining.length, snapshot.matchedFiles - (snapshot.files.length - remaining.length));
          snapshot.files = remaining;
          try { await this.replaceCache("last-scan.json", JSON.stringify(snapshot)); } catch { cacheUpdated = false; }
        }
      }
      return { status: "deleted" as const, cacheUpdated };
    });
    this.deletions.add(operation);
    try { return await operation; }
    finally { this.deletions.delete(operation); }
  }

  private async verifiedFile(path: string): Promise<{ stat: BigIntStats; identity: HostFileIdentity }> {
    if (!isAbsolute(path) || path.includes("\0") || resolve(path) !== path) throw new HostDiskError("文件路径无效。", 400);
    const roots = this.roots.map((root) => ({ root, path: resolve(root.path), rel: relative(resolve(root.path), path) }))
      .filter(({ root, rel }) => rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)
        && !root.excluded.some((item) => path === resolve(item) || path.startsWith(resolve(item) + sep)))
      .sort((a, b) => b.path.length - a.path.length);
    const selectedRoot = roots[0];
    if (!selectedRoot) throw new HostDiskError("文件不在允许的系统盘范围内。", 403);
    try {
      const devices = new Set<string>();
      for (const root of this.roots) {
        try {
          const stat = await lstat(root.path, { bigint: true });
          if (stat.isDirectory() && !stat.isSymbolicLink()) devices.add(String(stat.dev));
        } catch { /* An unavailable secondary system volume cannot be an allowed device. */ }
      }
      const stat = await lstat(path, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink()) throw new HostDiskError("目标不再是普通文件，请重新扫描。", 409);
      if (!devices.has(String(stat.dev))) throw new HostDiskError("文件不在允许的系统盘范围内。", 403);
      const expected = resolve(await realpath(selectedRoot.path), selectedRoot.rel);
      if (await realpath(path) !== expected) throw new HostDiskError("文件路径发生变化，请重新扫描。", 409);
      const latest = await lstat(path, { bigint: true });
      if (!latest.isFile() || latest.isSymbolicLink() || !sameFileIdentity(fileIdentity(stat), fileIdentity(latest))) {
        throw new HostDiskError("文件已变化或被替换，请重新扫描后重试。", 409);
      }
      return { stat: latest, identity: fileIdentity(latest) };
    } catch (error) {
      if (error instanceof HostDiskError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new HostDiskError("文件不存在或路径已变化，请刷新结果。", 404);
      if (code === "EACCES" || code === "EPERM") throw new HostDiskError("没有权限访问该文件。", 403);
      throw new HostDiskError("无法核对文件，请刷新后重试。", 503);
    }
  }

  private async withCacheWrite<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.cacheWriteTail;
    let release!: () => void;
    this.cacheWriteTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await operation(); }
    finally { release(); }
  }

  private async replaceCache(name: "last-scan.json" | "scan.txt", text: string, check: () => void = () => {}): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `scan-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
      check();
      await rename(temporary, join(this.directory, name));
    } finally { await unlink(temporary).catch(() => {}); }
  }

  private async run(progress: ScanProgress, signal: AbortSignal, authorized: () => boolean): Promise<void> {
    let lastAuthorizationCheck = 0;
    const check = (forceAuthorization = false): void => {
      if (signal.aborted) throw new DOMException("Scan cancelled", "AbortError");
      const now = Date.now();
      if (forceAuthorization || now - lastAuthorizationCheck >= 1_000) {
        if (!authorized()) throw new HostDiskError("设备授权已失效，扫描已停止。", 401);
        lastAuthorizationCheck = now;
      }
    };
    check(true);
    const allowedDevices = new Set<string>();
    for (const root of this.roots) {
      try {
        const info = await lstat(root.path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid root");
        allowedDevices.add(info.dev.toString());
      } catch {
        if (root === this.roots[0]) throw new HostDiskError("无法读取系统盘。", 503);
        progress.skipped++;
      }
    }
    const visited = new Set<string>();
    const minimumBytes = BigInt(progress.minimumBytes);
    const results = this.scanFiles;
    let firstMatch = true;
    // Traverse the logical root before the macOS Data root to prefer familiar paths.
    const stack = [...this.roots].reverse().map((root) => ({ path: root.path, root }));
    while (stack.length) {
      check();
      const current = stack.pop()!;
      let directory: Awaited<ReturnType<typeof opendir>> | null = null;
      try {
        const info = await lstat(current.path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink() || !allowedDevices.has(info.dev.toString())) continue;
        const identity = `${info.dev}:${info.ino}`;
        if (visited.has(identity)) continue;
        visited.add(identity);
        directory = await opendir(current.path);
        let batch: string[] = [];
        const processBatch = async (): Promise<void> => {
          const paths = batch; batch = [];
          const entries = await Promise.all(paths.map(async (path) => {
            try { return { path, info: await lstat(path, { bigint: true }) }; }
            catch { progress.skipped++; return null; }
          }));
          if (this.onBatchRead) await this.onBatchRead();
          check();
          const matches: HostDiskFile[] = [];
          for (const entry of entries) {
            if (!entry || entry.info.isSymbolicLink() || !allowedDevices.has(entry.info.dev.toString())) continue;
            if (entry.info.isDirectory()) { stack.push({ path: entry.path, root: current.root }); continue; }
            if (!entry.info.isFile()) continue;
            let identity: HostFileIdentity | undefined;
            const deleted = this.deletedDuringScan.size ? this.deletedDuringScan.get(entry.path) : undefined;
            if (deleted) {
              identity = fileIdentity(entry.info);
              if (deleted.some((item) => sameFileIdentity(item, identity!))) continue;
            }
            progress.scannedFiles++;
            if (entry.info.size < minimumBytes) continue;
            matches.push({ path: entry.path, sizeBytes: Number(entry.info.size), modifiedAt: entry.info.mtime.toISOString(), identity: identity ?? fileIdentity(entry.info) });
          }
          if (!matches.length) return;
          await this.withCacheWrite(async () => {
            check();
            // A deletion can finish while this batch waits for the writer.
            const kept = matches.filter(file => !this.deletedDuringScan.get(file.path)?.some(id => sameFileIdentity(id, file.identity!)));
            if (!kept.length) return;
            const { startedAt, minimumBytes, scannedFiles, skipped } = progress;
            const text = kept.map(file => JSON.stringify({ startedAt, minimumBytes, scannedFiles, skipped, file }) + "\n").join("");
            try {
              if (firstMatch) await this.replaceCache("scan.txt", text, () => check(true));
              else await this.appendScanText(text);
            } catch (error) {
              if (error instanceof HostDiskError || signal.aborted) throw error;
              throw new HostDiskError("无法写入扫描记录 scan.txt，请检查磁盘空间和写入权限。", 503);
            }
            firstMatch = false;
            progress.matchedFiles += kept.length;
            for (const file of kept) rankFile(results, file);
          });
        };
        for await (const entry of directory) {
          check();
          const path = join(current.path, entry.name);
          if (entry.isSymbolicLink() || path === this.textPath || current.root.excluded.some((excluded) => path === excluded || path.startsWith(excluded + sep))) continue;
          batch.push(path);
          if (batch.length >= BATCH_SIZE) await processBatch();
        }
        directory = null; // for-await closes the directory.
        if (batch.length) await processBatch();
      } catch (error) {
        if (signal.aborted || error instanceof HostDiskError) throw error;
        progress.skipped++;
      } finally {
        if (directory) await directory.close().catch(() => {});
      }
    }
    check(true);
    await this.withCacheWrite(async () => {
      check(true);
      const snapshot: HostDiskSnapshot = {
        version: 1, startedAt: progress.startedAt, finishedAt: new Date().toISOString(), minimumBytes: progress.minimumBytes,
        scannedFiles: progress.scannedFiles, matchedFiles: progress.matchedFiles, skipped: progress.skipped, files: [...results],
      };
      await this.replaceCache("last-scan.json", JSON.stringify(snapshot), () => check(true));
      progress.state = "complete";
    });
  }
}
