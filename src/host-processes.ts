import { execFile } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { cpuCurrentLoad, mem, processes } from "systeminformation";

const execFileAsync = promisify(execFile);
const CACHE_MS = 1_500;
const CPU_BASELINE_MAX_AGE_MS = 15_000;
const COMMAND_TIMEOUT_MS = 7_000;
const MAX_TEXT = 2_000;

type RawProcess = Awaited<ReturnType<typeof processes>>["list"][number];
type CpuData = Awaited<ReturnType<typeof cpuCurrentLoad>>;

export interface HostProcessRow {
  pid: number;
  parentPid: number;
  name: string;
  user: string;
  started: string;
  state: string;
  cpuPercent: number | null;
  rssBytes: number | null;
  footprintBytes: number | null;
}

export interface HostFileTable {
  used: string;
  limit: string;
}

export interface HostProcessSnapshot {
  sampledAt: string;
  hostname: string;
  platform: string;
  cpu: { totalPercent: number | null; userPercent: number | null; systemPercent: number | null; cores: number };
  memory: { totalBytes: number; usedBytes: number | null; availableBytes: number | null; wiredBytes: number | null; compressedBytes: number | null; swapUsedBytes: number | null; swapTotalBytes: number | null };
  footprintAvailable: boolean;
  fileTable: HostFileTable | null;
  processes: HostProcessRow[];
}

export interface HostProcessDetail {
  process: HostProcessRow;
  executable: string | null;
  arguments: string | null;
  cwd: string | null;
  cpuTimeSeconds: number | null;
  virtualMemoryBytes: number | null;
  parent: { pid: number; name: string } | null;
  children: Array<{ pid: number; name: string }>;
  childrenTruncated: boolean;
  terminationIdentity: string | null;
}

export class HostProcessError extends Error {
  constructor(message: string, public readonly statusCode = 503) { super(message); }
}

interface PendingSnapshot {
  controller: AbortController;
  waiters: number;
  settled: boolean;
  promise: Promise<HostProcessSnapshot>;
}

interface HostProcessSources {
  cpu: typeof cpuCurrentLoad;
  memory: typeof mem;
  processes: typeof processes;
  command: typeof command;
  readTextFile: typeof readTextFile;
  signal: (pid: number, signal: "SIGKILL") => void;
  platform: string;
  hostname: () => string;
}

function aborted(): DOMException { return new DOMException("采样已取消", "AbortError"); }

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function command(file: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  try {
    const result = await execFileAsync(file, args, {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, signal,
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
    return result.stdout;
  } catch {
    if (signal?.aborted) throw aborted();
    return null;
  }
}

async function readTextFile(path: string, signal?: AbortSignal): Promise<string | null> {
  try { return await readFile(path, { encoding: "utf8", signal }); }
  catch {
    if (signal?.aborted) throw aborted();
    return null;
  }
}

/** The system-wide file table is distinct from individual process descriptor limits. */
export function parseHostFileTable(output: string, platform: string): HostFileTable | null {
  const values = output.trim().split(/\s+/);
  const expected = platform === "darwin" ? 2 : platform === "linux" ? 3 : 0;
  if (!expected || values.length !== expected || values.some((value) => !/^\d+$/.test(value))) return null;
  const allocated = BigInt(values[0]!);
  const unused = platform === "linux" ? BigInt(values[1]!) : 0n;
  const limit = BigInt(values[expected - 1]!);
  if (limit <= 0n || unused > allocated) return null;
  return { used: (allocated - unused).toString(), limit: limit.toString() };
}

function numeric(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function size(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT]?)B?\+?$/i.exec(value.trim());
  if (!match) return null;
  return Math.round(Number(match[1]) * 1024 ** ["", "K", "M", "G", "T"].indexOf(match[2]!.toUpperCase()));
}

export function parseHostTopMemory(output: string): Map<number, number> {
  const result = new Map<number, number>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!match) continue;
    const bytes = size(match[2]!);
    if (bytes !== null) result.set(Number(match[1]), bytes);
  }
  return result;
}

export function parseHostVmStat(output: string): { wiredBytes: number | null; compressedBytes: number | null } {
  const pageSize = Number(/page size of (\d+) bytes/i.exec(output)?.[1]);
  const pages = (label: string): number | null => {
    const count = new RegExp(`^${label}:\\s*(\\d+)\\.`, "m").exec(output)?.[1];
    return pageSize > 0 && count !== undefined ? Number(count) * pageSize : null;
  };
  return { wiredBytes: pages("Pages wired down"), compressedBytes: pages("Pages occupied by compressor") };
}

export function parseHostSwap(output: string): { usedBytes: number | null; totalBytes: number | null } {
  const read = (key: string): number | null => {
    const value = new RegExp(`\\b${key}\\s*=\\s*(\\d+(?:\\.\\d+)?[KMGT]?)`, "i").exec(output)?.[1];
    return value ? size(value) : null;
  };
  return { usedBytes: read("used"), totalBytes: read("total") };
}

/** Arguments may contain credentials. Keep the executable useful while masking common secret forms. */
export function redactHostProcessText(value: string): string {
  return value.replace(/[\r\n\0]/g, " ")
    .replace(/((?:--?[^\s=]*(?:token|password|passwd|secret|api[-_]?key|authorization|credential)[^\s=]*|\b[A-Z_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY|CREDENTIAL)[A-Z_]*)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[已隐藏]")
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[已隐藏]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, "$1?[已隐藏]")
    .slice(0, MAX_TEXT);
}

function rowFor(item: RawProcess, footprints: Map<number, number>): HostProcessRow {
  return {
    pid: item.pid, parentPid: item.parentPid, name: redactHostProcessText(item.name || item.command || "未知进程").slice(0, 250),
    user: item.user || "未知", started: item.started || "", state: item.state || "unknown",
    cpuPercent: numeric(item.cpu), rssBytes: numeric(item.memRss) === null ? null : item.memRss * 1024,
    footprintBytes: footprints.get(item.pid) ?? null,
  };
}

function matchingStart(expected: string, actual: string): boolean {
  const normalize = (value: string): string => value.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T");
  const left = Date.parse(normalize(expected));
  const right = Date.parse(normalize(actual));
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 3_000;
}

interface NativeProcessIdentity {
  pid: number;
  parentPid: number;
  uid: number;
  state: string;
  started: string;
  executable: string;
}

function parseNativeIdentity(output: string | null): NativeProcessIdentity | null {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/.exec(output ?? "");
  if (!match) return null;
  return { pid: Number(match[1]), parentPid: Number(match[2]), uid: Number(match[3]), state: match[4]!,
    started: match[5]!.replace(/\s+/g, " "), executable: match[6]! };
}

export class HostProcessMonitor {
  private pending: PendingSnapshot | null = null;
  private cached: { at: number; value: HostProcessSnapshot } | null = null;
  private generation = 0;
  private lastCpuAt = 0;
  private readonly identitySecret = randomBytes(32);
  private readonly terminating = new Set<number>();
  private readonly sources: HostProcessSources;

  constructor(sources: Partial<HostProcessSources> = {}) {
    this.sources = { cpu: cpuCurrentLoad, memory: mem, processes, command, readTextFile,
      signal: (pid, signal) => { process.kill(pid, signal); }, platform: process.platform, hostname, ...sources };
  }

  // systeminformation derives start time from elapsed time. Keep ps lstart, UID and executable
  // stable across confirmation, then recheck just before signaling; the OS call is not atomic.
  private async nativeIdentity(pid: number, signal?: AbortSignal): Promise<NativeProcessIdentity | null> {
    if (this.sources.platform !== "darwin" && this.sources.platform !== "linux") return null;
    const output = await this.sources.command("/bin/ps", ["-p", String(pid), "-o", "pid=,ppid=,uid=,state=,lstart=,comm="], signal);
    const identity = parseNativeIdentity(output);
    return identity?.pid === pid && !/^[ZX]/i.test(identity.state) ? identity : null;
  }

  private identityToken(identity: NativeProcessIdentity): string {
    return createHmac("sha256", this.identitySecret).update(JSON.stringify([
      identity.pid, identity.parentPid, identity.uid, identity.started, identity.executable,
    ])).digest("hex");
  }

  async snapshot(signal?: AbortSignal): Promise<HostProcessSnapshot> {
    if (signal?.aborted) throw aborted();
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    let pending = this.pending;
    if (!pending || pending.controller.signal.aborted) {
      const controller = new AbortController();
      pending = { controller, waiters: 0, settled: false, promise: Promise.resolve(null as never) };
      const current = pending;
      const generation = this.generation;
      current.promise = this.collect(controller.signal).then((value) => {
        if (!controller.signal.aborted && generation === this.generation) this.cached = { at: Date.now(), value };
        return value;
      }).finally(() => {
        current.settled = true;
        if (this.pending === current) this.pending = null;
      });
      this.pending = current;
    }
    pending.waiters++;
    try { return await waitWithSignal(pending.promise, signal); }
    finally {
      pending.waiters--;
      if (!pending.waiters && !pending.settled) pending.controller.abort();
    }
  }

  private async readCpu(signal: AbortSignal): Promise<CpuData> {
    if (!this.lastCpuAt || Date.now() - this.lastCpuAt > CPU_BASELINE_MAX_AGE_MS) {
      await waitWithSignal(this.sources.cpu(), signal);
      await waitWithSignal(new Promise<void>((resolve) => setTimeout(resolve, 250)), signal);
    }
    const result = await waitWithSignal(this.sources.cpu(), signal);
    this.lastCpuAt = Date.now();
    return result;
  }

  private async collect(signal: AbortSignal): Promise<HostProcessSnapshot> {
    const isMac = this.sources.platform === "darwin";
    const [cpu, memory, list, topOutput, vmOutput, swapOutput, fileTableOutput] = await Promise.all([
      this.readCpu(signal), waitWithSignal(this.sources.memory(), signal), waitWithSignal(this.sources.processes(), signal),
      isMac ? this.sources.command("/usr/bin/top", ["-l", "1", "-n", "99999", "-stats", "pid,mem"], signal) : Promise.resolve(null),
      isMac ? this.sources.command("/usr/bin/vm_stat", [], signal) : Promise.resolve(null),
      isMac ? this.sources.command("/usr/sbin/sysctl", ["-n", "vm.swapusage"], signal) : Promise.resolve(null),
      isMac ? this.sources.command("/usr/sbin/sysctl", ["-n", "kern.num_files", "kern.maxfiles"], signal)
        : this.sources.platform === "linux" ? this.sources.readTextFile("/proc/sys/fs/file-nr", signal) : Promise.resolve(null),
    ]);
    if (signal.aborted) throw aborted();
    if (!list.list.length) throw new HostProcessError("无法读取主机进程，请检查 Bridge 进程权限。");
    if (!Number.isFinite(memory.total) || memory.total <= 0) throw new HostProcessError("无法读取主机内存信息。");
    const footprints = parseHostTopMemory(topOutput ?? "");
    const vm = parseHostVmStat(vmOutput ?? "");
    const swap = isMac ? parseHostSwap(swapOutput ?? "") : { usedBytes: numeric(memory.swapused), totalBytes: numeric(memory.swaptotal) };
    return {
      sampledAt: new Date().toISOString(), hostname: this.sources.hostname(), platform: this.sources.platform,
      cpu: { totalPercent: numeric(cpu.currentLoad), userPercent: numeric(cpu.currentLoadUser), systemPercent: numeric(cpu.currentLoadSystem), cores: cpu.cpus.length },
      memory: { totalBytes: memory.total, usedBytes: numeric(memory.active), availableBytes: numeric(memory.available),
        wiredBytes: vm.wiredBytes, compressedBytes: vm.compressedBytes, swapUsedBytes: swap.usedBytes, swapTotalBytes: swap.totalBytes },
      footprintAvailable: footprints.size > 0,
      fileTable: parseHostFileTable(fileTableOutput ?? "", this.sources.platform),
      processes: list.list.map((item) => rowFor(item, footprints)),
    };
  }

  async detail(pid: number, started: string, signal?: AbortSignal): Promise<HostProcessDetail> {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !started || started.length > 40) throw new HostProcessError("进程标识无效，请刷新后重试。", 400);
    const list = await waitWithSignal(this.sources.processes(), signal);
    const item = list.list.find((entry) => entry.pid === pid);
    if (!item) throw new HostProcessError("进程已退出，请刷新列表。", 404);
    if (!matchingStart(started, item.started)) throw new HostProcessError("进程已退出或 PID 已被重新使用，请刷新列表。", 409);
    const [cwdOutput, identity] = await Promise.all([
      this.sources.command("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], signal),
      this.nativeIdentity(pid, signal),
    ]);
    const cwd = cwdOutput?.split(/\r?\n/).find((line) => line.startsWith("n"))?.slice(1) || null;
    const terminationIdentity = identity && pid > 1 && pid !== process.pid && identity.parentPid === item.parentPid
      && matchingStart(started, identity.started) && matchingStart(item.started, identity.started)
      ? this.identityToken(identity) : null;
    const snapshot = this.cached?.value;
    const previous = snapshot?.processes.find((entry) => entry.pid === pid && matchingStart(started, entry.started));
    const parent = list.list.find((entry) => entry.pid === item.parentPid);
    const children = list.list.filter((entry) => entry.parentPid === pid);
    return {
      process: { ...rowFor(item, new Map()), footprintBytes: previous?.footprintBytes ?? null },
      executable: item.path ? redactHostProcessText(`${item.path}/${item.command}`) : redactHostProcessText(item.command) || null,
      arguments: item.params ? redactHostProcessText(item.params) : null,
      cwd, cpuTimeSeconds: numeric(item.cpuTime), virtualMemoryBytes: numeric(item.memVsz) === null ? null : item.memVsz * 1024,
      parent: parent ? { pid: parent.pid, name: redactHostProcessText(parent.name).slice(0, 250) } : null,
      children: children.slice(0, 50).map((entry) => ({ pid: entry.pid, name: redactHostProcessText(entry.name).slice(0, 250) })),
      childrenTruncated: children.length > 50,
      terminationIdentity,
    };
  }

  async terminate(pid: number, identity: string, isAuthorized: () => boolean): Promise<{ status: "signal-sent" }> {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !/^[0-9a-f]{64}$/.test(identity)) {
      throw new HostProcessError("进程标识无效或不能结束此进程，请刷新后重试。", 400);
    }
    if (this.terminating.has(pid)) throw new HostProcessError("该进程的结束操作正在进行。", 409);
    this.terminating.add(pid);
    try {
      if (!isAuthorized()) throw new HostProcessError("设备授权已失效。", 401);
      const current = await this.nativeIdentity(pid);
      if (!current) throw new HostProcessError("无法确认进程身份，进程可能已退出，请刷新列表。", 409);
      const expected = Buffer.from(identity, "hex");
      const actual = Buffer.from(this.identityToken(current), "hex");
      if (!timingSafeEqual(expected, actual)) throw new HostProcessError("进程已退出或 PID 已被重新使用，请刷新列表。", 409);
      if (!isAuthorized()) throw new HostProcessError("设备授权已失效。", 401);
      try { this.sources.signal(pid, "SIGKILL"); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") throw new HostProcessError("进程已退出，请刷新列表。", 404);
        if (code === "EPERM" || code === "EACCES") throw new HostProcessError("没有权限结束该进程。", 403);
        throw new HostProcessError("无法结束该进程，请刷新后重试。", 503);
      }
      this.generation++;
      this.cached = null;
      this.pending = null;
      return { status: "signal-sent" };
    } finally {
      this.terminating.delete(pid);
    }
  }
}
