import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID, verify } from "node:crypto";
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { digest, latestWebRelease, webAppId, type WebManifest } from "./mobile-web-bundle.js";
import type { StoredMobileApp } from "./types.js";

type BuildState = "idle" | "running" | "succeeded" | "failed";
interface PersistedBuild {
  state: Exclude<BuildState, "idle">;
  ownerPid: number;
  childPid?: number;
  startedAt: string;
  finishedAt?: string;
  message?: string;
}
interface LockOwner { token: string; ownerPid: number; childPid?: number }
export interface MobileWebBuildStatus {
  available: boolean;
  state: BuildState;
  sourcePath: string | null;
  unavailableReason?: string;
  message?: string;
  startedAt?: string;
  finishedAt?: string;
  log?: string;
  latest: { build: number; revision: string; size: number; notes: string } | null;
}

function alive(pid?: number): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function findBun(): string | null {
  const configured = process.env.FEISHU_CODEX_BRIDGE_ANDROID_BUILD_BUN?.trim();
  const candidates = [configured, /^bun(?:\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : null,
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map(part => join(part, "bun"))];
  for (const path of candidates) {
    if (!path) continue;
    try { accessSync(path, constants.X_OK); return path; } catch { /* try another */ }
  }
  return null;
}

function sourceFor(app: StoredMobileApp): string {
  if (!app.ios || !app.android || app.ios.bundle_id !== webAppId || app.android.package_name !== webAppId) {
    throw new Error("请为 bjump 配置相同标识的 iOS 和 Android。");
  }
  const androidSuffix = sep + join("android", "app", "build", "outputs", "apk", "debug", "app-debug.apk");
  const apk = resolve(app.android.apk_path);
  const androidSource = app.android.source_path || (apk.endsWith(androidSuffix) ? apk.slice(0, -androidSuffix.length) : "");
  if (!androidSource) throw new Error("请在 Android 配置中填写 bjump 源码目录。");
  try {
    const iosRoot = realpathSync(app.ios.source_path);
    const androidRoot = realpathSync(androidSource);
    const script = realpathSync(join(iosRoot, "scripts/mobile-web-update.ts"));
    const scriptRelative = relative(iosRoot, script);
    const pkg = JSON.parse(readFileSync(join(iosRoot, "package.json"), "utf8")) as { name?: unknown };
    if (iosRoot !== androidRoot || !statSync(iosRoot).isDirectory() || !statSync(script).isFile()
      || !scriptRelative || scriptRelative === ".." || scriptRelative.startsWith(`..${sep}`) || isAbsolute(scriptRelative)
      || pkg.name !== "feishu-codex-bridge") throw new Error("mismatch");
    return iosRoot;
  } catch {
    throw new Error("bjump 的 iOS 和 Android 必须指向同一个有效的 Bridge 源码目录。");
  }
}

/** Tracks one managed build per served release directory across Bridge processes. */
export class MobileWebBuild {
  private readonly children = new Set<number>();
  private readonly stateDirectory: string;
  private readonly signingDirectory: string;
  get hasActiveOperations(): boolean { return this.children.size > 0; }
  constructor(private readonly releaseDirectory: string, signingDirectory?: string) {
    const key = createHash("sha256").update(resolve(releaseDirectory)).digest("hex").slice(0, 24);
    this.stateDirectory = join(tmpdir(), `bridge-managed-web-build-${key}`);
    this.signingDirectory = signingDirectory || process.env.BRIDGE_WEB_SIGNING_DIR || join(homedir(), ".config/feishu-codex-bridge/web-signing");
  }
  private file(name: string): string { return join(this.stateDirectory, name); }
  private readState(): PersistedBuild | null {
    try {
      const state = JSON.parse(readFileSync(this.file("status.json"), "utf8")) as PersistedBuild;
      return ["running", "succeeded", "failed"].includes(state.state) ? state : null;
    } catch { return null; }
  }
  private save(state: PersistedBuild): void {
    const temp = this.file(`status-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.file("status.json"));
    } finally { rmSync(temp, { force: true }); }
  }
  private log(): string | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(this.file("build.log"), "r");
      const size = statSync(this.file("build.log")).size;
      const data = Buffer.alloc(Math.min(size, 12_000));
      const count = readSync(fd, data, 0, data.length, Math.max(0, size - data.length));
      return data.subarray(0, count).toString("utf8").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim() || undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  private validateKey(): void {
    try {
      const key = createPrivateKey(readFileSync(join(this.signingDirectory, "private.pem")));
      const actual = createPublicKey(key).export({ format: "der", type: "spki" });
      const expected = readFileSync(join(this.signingDirectory, "public.der"));
      if (!actual.equals(expected)) throw new Error("mismatch");
    } catch { throw new Error("页面签名密钥不可用或不匹配，请检查既有密钥；不要重新生成已安装 App 的密钥。"); }
  }
  private async latest(): Promise<MobileWebBuildStatus["latest"]> {
    const envelope = await latestWebRelease(this.releaseDirectory);
    if (!envelope) return null;
    const raw = Buffer.from(envelope.manifest, "base64");
    const key = createPublicKey({ key: readFileSync(join(this.signingDirectory, "public.der")), format: "der", type: "spki" });
    if (!verify("sha256", raw, key, Buffer.from(envelope.signature, "base64"))) throw new Error("页面发布记录的签名无效。");
    const manifest = JSON.parse(raw.toString("utf8")) as WebManifest;
    const revision = digest(raw);
    const size = statSync(join(this.releaseDirectory, revision, "payload.bin")).size;
    if (manifest.appId !== webAppId || !Number.isSafeInteger(manifest.build) || manifest.build < 1 || typeof manifest.notes !== "string") {
      throw new Error("页面发布记录无效。");
    }
    return { build: manifest.build, revision, size, notes: manifest.notes };
  }
  private acquire(): { child: (pid: number) => void; release: () => void } {
    mkdirSync(this.stateDirectory, { recursive: true, mode: 0o700 });
    const lock = this.file("lock"), ownerPath = join(lock, "owner.json"), token = randomUUID();
    const create = () => {
      mkdirSync(lock, { mode: 0o700 });
      try { writeFileSync(ownerPath, JSON.stringify({ token, ownerPid: process.pid }), { mode: 0o600, flag: "wx" }); }
      catch (error) { rmSync(lock, { recursive: true, force: true }); throw error; }
    };
    try { create(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const guard = this.file("reclaim");
      try { mkdirSync(guard, { mode: 0o700 }); }
      catch { throw new Error("页面资源构建正在进行中。"); }
      try {
        let owner: LockOwner | null = null;
        try { owner = JSON.parse(readFileSync(ownerPath, "utf8")) as LockOwner; } catch { /* a new owner may still be writing */ }
        const recent = (() => { try { return Date.now() - statSync(lock).mtimeMs < 30_000; } catch { return true; } })();
        if ((owner && (alive(owner.ownerPid) || alive(owner.childPid))) || (!owner && recent)) throw new Error("页面资源构建正在进行中。");
        rmSync(lock, { recursive: true, force: true });
        try { create(); } catch { throw new Error("页面资源构建正在进行中。"); }
      } finally { rmSync(guard, { recursive: true, force: true }); }
    }
    return {
      child(pid) { writeFileSync(ownerPath, JSON.stringify({ token, ownerPid: process.pid, childPid: pid }), { mode: 0o600 }); },
      release() {
        try {
          const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as LockOwner;
          if (owner.token === token) rmSync(lock, { recursive: true, force: true });
        } catch { /* never remove another job's lock */ }
      },
    };
  }
  supports(app: StoredMobileApp): boolean {
    return app.ios?.bundle_id === webAppId || app.android?.package_name === webAppId;
  }
  async status(app: StoredMobileApp): Promise<MobileWebBuildStatus | null> {
    if (!this.supports(app)) return null;
    let sourcePath: string | null = null, unavailableReason: string | undefined;
    let latest: MobileWebBuildStatus["latest"] = null;
    try {
      latest = await this.latest();
    } catch (error) { unavailableReason = error instanceof Error ? error.message : "无法读取当前页面版本。"; }
    try {
      sourcePath = sourceFor(app);
      if (!app.enabled) throw new Error("该 App 已停用。");
      if (!findBun()) throw new Error("找不到 Bun，无法构建页面资源。");
      this.validateKey();
    } catch (error) { unavailableReason = error instanceof Error ? error.message : "页面资源配置不可用。"; }
    const saved = this.readState();
    let state: BuildState = saved?.state ?? "idle";
    let message = saved?.message;
    if (state === "running" && !this.children.has(saved?.childPid ?? 0) && !(saved?.childPid ? alive(saved.childPid) : alive(saved?.ownerPid))) {
      state = "failed";
      message = "构建已中断，请检查日志和当前发布版本后重试。";
    }
    return { available: !unavailableReason && state !== "running", state, sourcePath, unavailableReason, message,
      startedAt: saved?.startedAt, finishedAt: saved?.finishedAt, log: saved ? this.log() : undefined, latest };
  }
  async start(app: StoredMobileApp, notes: unknown): Promise<void> {
    if (typeof notes !== "string" || !notes.trim() || notes.trim().length > 2048 || notes.includes("\0")) throw new Error("请填写不超过 2048 个字符的更新说明。");
    const current = await this.status(app);
    if (!current) throw new Error("该 App 不支持 bjump 页面资源发布。");
    if (current.state === "running") throw new Error("页面资源构建正在进行中。");
    if (!current.available || !current.sourcePath) throw new Error(current.unavailableReason || "页面资源构建不可用。");
    const bun = findBun();
    if (!bun) throw new Error("找不到 Bun，无法构建页面资源。");
    const lock = this.acquire();
    let child: ChildProcess | undefined, fd: number | undefined, spawnError: string | undefined;
    const startedAt = new Date().toISOString();
    let state: PersistedBuild = { state: "running", ownerPid: process.pid, startedAt };
    try {
      fd = openSync(this.file("build.log"), "w", 0o600);
      child = spawn(bun, [join(current.sourcePath, "scripts/mobile-web-update.ts"), "build-publish", "--notes", notes.trim()], {
        cwd: current.sourcePath, env: { ...process.env, BRIDGE_WEB_RELEASE_DIR: this.releaseDirectory, BRIDGE_WEB_SIGNING_DIR: this.signingDirectory },
        stdio: ["ignore", fd, fd],
      });
      child.once("error", error => { spawnError = error.message; });
      closeSync(fd); fd = undefined;
      if (!child.pid) throw new Error("无法启动页面资源构建。");
      const pid = child.pid;
      state = { ...state, childPid: pid };
      lock.child(pid); this.save(state); this.children.add(pid);
      child.once("close", (code, signal) => {
        void (async () => {
          let message: string;
          let success = code === 0 && !spawnError;
          if (success) {
            try {
              const latest = await this.latest();
              if (!latest || latest.revision === current.latest?.revision || latest.notes !== notes.trim()) throw new Error("未发现刚发布的页面版本。");
              message = `页面版本 ${latest.build} 已发布，iOS 和 Android 可检查下载。`;
            } catch (error) { success = false; message = error instanceof Error ? error.message : "无法确认发布结果。"; }
          } else message = spawnError || `页面资源构建或发布失败${signal ? `（${signal}）` : `（退出码 ${code ?? "未知"}）`}，请检查当前发布版本及日志。`;
          try { this.save({ ...state, state: success ? "succeeded" : "failed", finishedAt: new Date().toISOString(), message }); }
          catch { /* A later status read will report an interrupted job and the current release. */ }
          finally { this.children.delete(pid); lock.release(); }
        })();
      });
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      child?.kill(); lock.release();
      throw error;
    }
  }
}
