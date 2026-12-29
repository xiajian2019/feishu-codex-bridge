import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PROCESS_FORMAT = "uid=,pid=,ppid=,pgid=,tpgid=,tty=,state=,rss=,%cpu=,lstart=,ucomm=";
const PANE_SEPARATOR = "___BRIDGE_PANE___";
const PANE_FORMAT = ["#{session_id}", "#{session_created}", "#{window_index}", "#{pane_id}", "#{pane_pid}", "#{pane_tty}", "#{session_name}", "#{pane_current_path}"].join(PANE_SEPARATOR);
const MAX_CHILDREN = 80;

interface ProcessRow {
  uid: number;
  pid: number;
  parentPid: number;
  processGroup: number;
  foregroundGroup: number;
  tty: string;
  state: string;
  rssBytes: number;
  cpuPercent: number;
  startedAt: string;
  name: string;
}

export interface CodexProcessPane {
  sessionId: string;
  sessionCreatedAt: number;
  sessionName: string;
  windowIndex: number;
  paneId: string;
  panePid: number;
  paneTty: string;
  cwd: string;
}

export interface CodexProcessChild {
  pid: number;
  parentPid: number;
  name: string;
  memoryBytes: number | null;
  memoryMetric: "footprint" | "rss";
}

export interface CodexProcess {
  pid: number;
  parentPid: number;
  name: string;
  kind: "tmux" | "app-server" | "app" | "other";
  startedAt: string;
  startedAtMs: number | null;
  cpuPercent: number;
  memoryBytes: number | null;
  memoryMetric: "footprint" | "rss";
  session: CodexProcessPane | null;
  children: CodexProcessChild[];
  childrenTruncated: boolean;
  canTerminate: boolean;
  identity: string;
}

export interface CodexProcessList {
  sampledAt: string;
  platform: string;
  tmuxAvailable: boolean;
  processes: CodexProcess[];
}

export interface CodexProcessMemory {
  sampledAt: string;
  footprintBytes: number | null;
  peakBytes: number | null;
  compressedOrSwappedBytes: number | null;
  categories: Array<{ name: string; dirtyBytes: number; compressedOrSwappedBytes: number }>;
}

export class CodexProcessError extends Error {
  constructor(message: string, public readonly statusCode: number) { super(message); }
}

type CommandRunner = (command: string, args: string[]) => Promise<string>;

async function runCommand(command: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete env.TMUX;
  delete env.TMUX_PANE;
  try {
    const result = await execFileAsync(command, args, { env, timeout: 7_000, maxBuffer: 16 * 1024 * 1024 });
    return result.stdout;
  } catch {
    throw new CodexProcessError(`${command} 查询失败或超时。`, 503);
  }
}

export function parseProcessRows(output: string): ProcessRow[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if (!match) return [];
    return [{
      uid: Number(match[1]), pid: Number(match[2]), parentPid: Number(match[3]),
      processGroup: Number(match[4]), foregroundGroup: Number(match[5]), tty: match[6]!,
      state: match[7]!, rssBytes: Number(match[8]) * 1024, cpuPercent: Number(match[9]),
      startedAt: match[10]!.replace(/\s+/g, " "), name: match[11]!.trim(),
    }];
  });
}

export function parseProcessPanes(output: string): CodexProcessPane[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const fields = line.split(PANE_SEPARATOR);
    if (fields.length !== 8) return [];
    const [sessionId, sessionCreatedAt, windowIndex, paneId, panePid, paneTty, sessionName, cwd] = fields;
    if (!/^\$\d+$/.test(sessionId!) || !/^\d+$/.test(sessionCreatedAt!) || !/^\d+$/.test(windowIndex!)
      || !/^%\d+$/.test(paneId!) || !/^\d+$/.test(panePid!) || !paneTty?.startsWith("/dev/") || !sessionName || !cwd) return [];
    return [{ sessionId: sessionId!, sessionCreatedAt: Number(sessionCreatedAt), sessionName,
      windowIndex: Number(windowIndex), paneId: paneId!, panePid: Number(panePid), paneTty, cwd }];
  });
}

function parseSize(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT]?)B?\+?$/i.exec(value.trim());
  if (!match) return null;
  const exponent = ["", "K", "M", "G", "T"].indexOf(match[2]!.toUpperCase());
  return Math.round(Number(match[1]) * 1024 ** exponent);
}

export function parseTopMemory(output: string): Map<number, number> {
  const result = new Map<number, number>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!match) continue;
    const bytes = parseSize(match[2]!);
    if (bytes !== null) result.set(Number(match[1]), bytes);
  }
  return result;
}

export function parseFootprint(output: string): CodexProcessMemory {
  const categories: CodexProcessMemory["categories"] = [];
  let compressedOrSwappedBytes: number | null = null;
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+B\s+(\d+)\s+B\s+\d+\s+B\s+\d+\s+B\s+\d+\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const name = match[3]!;
    if (name === "TOTAL") compressedOrSwappedBytes = Number(match[2]);
    else if (/^MALLOC(?:_|\s)/.test(name) || name === "stack") {
      categories.push({ name, dirtyBytes: Number(match[1]), compressedOrSwappedBytes: Number(match[2]) });
    }
  }
  const readAuxiliary = (name: string): number | null => {
    const match = new RegExp(`^\\s*${name}:\\s*(\\d+)\\s*B\\s*$`, "m").exec(output);
    return match ? Number(match[1]) : null;
  };
  return { sampledAt: new Date().toISOString(), footprintBytes: readAuxiliary("phys_footprint"), peakBytes: readAuxiliary("phys_footprint_peak"),
    compressedOrSwappedBytes, categories };
}

function isCodexExecutable(row: ProcessRow): boolean { return /^codex(?:\.exe)?$/i.test(row.name); }
function isCodexApp(row: ProcessRow): boolean { return /^codex\s*\(/i.test(row.name); }

function commandMode(command: string | undefined): "interactive" | "app-server" | "other" | "unknown" {
  if (!command || !/(?:^|\/)codex(?:\.exe)?(?=\s|$)/i.test(command)) return "unknown";
  if (/(?:^|\s)app-server(?=\s|$)/i.test(command)) return "app-server";
  if (/(?:^|\s)(?:exec|mcp-server|mcp|e)(?=\s|$)/i.test(command)) return "other";
  return "interactive";
}

function belongsToPane(row: ProcessRow, pane: CodexProcessPane, rows: Map<number, ProcessRow>): boolean {
  if (row.tty !== pane.paneTty.replace(/^\/dev\//, "")) return false;
  const visited = new Set<number>();
  let current: ProcessRow | undefined = row;
  while (current && !visited.has(current.pid)) {
    if (current.pid === pane.panePid) return true;
    visited.add(current.pid);
    current = rows.get(current.parentPid);
  }
  return false;
}

function hasCodexParent(row: ProcessRow, pane: CodexProcessPane, rows: Map<number, ProcessRow>): boolean {
  const visited = new Set<number>();
  let current = rows.get(row.parentPid);
  while (current && !visited.has(current.pid)) {
    if (isCodexExecutable(current)) return true;
    if (current.pid === pane.panePid) return false;
    visited.add(current.pid);
    current = rows.get(current.parentPid);
  }
  return false;
}

export class CodexProcessManager {
  private readonly secret = randomBytes(32);
  private readonly run: CommandRunner;
  private readonly signal: (pid: number) => void;
  private readonly uid: number | undefined;
  private readonly platform: string;
  private cached: { at: number; value: CodexProcessList } | null = null;
  private pending: Promise<CodexProcessList> | null = null;
  private generation = 0;
  private readonly terminating = new Set<number>();
  private inspectingMemory = false;

  constructor(options: { run?: CommandRunner; signal?: (pid: number) => void; uid?: number; platform?: string } = {}) {
    this.run = options.run ?? runCommand;
    this.signal = options.signal ?? ((pid) => { process.kill(pid, "SIGTERM"); });
    this.uid = options.uid ?? process.getuid?.();
    this.platform = options.platform ?? process.platform;
  }

  async list(): Promise<CodexProcessList> {
    if (this.cached && Date.now() - this.cached.at < 5_000) return this.cached.value;
    if (this.pending) return this.pending;
    const generation = this.generation;
    const pending = this.snapshot(true).then((value) => {
      if (generation === this.generation) this.cached = { at: Date.now(), value };
      return value;
    });
    this.pending = pending;
    try { return await pending; }
    finally { if (this.pending === pending) this.pending = null; }
  }

  private invalidate(): void {
    this.generation += 1;
    this.cached = null;
    this.pending = null;
  }

  private async snapshot(includeMemory: boolean): Promise<CodexProcessList> {
    if (this.uid === undefined) throw new CodexProcessError("当前平台无法验证进程所属用户。", 503);
    const [processOutput, paneResult, topResult] = await Promise.all([
      this.run("ps", ["-ww", "-A", "-o", PROCESS_FORMAT]),
      this.run("tmux", ["list-panes", "-a", "-F", PANE_FORMAT]).then((output) => ({ output, available: true }), () => ({ output: "", available: false })),
      includeMemory && this.platform === "darwin"
        ? this.run("top", ["-l", "1", "-stats", "pid,mem"]).catch(() => "") : Promise.resolve(""),
    ]);
    const rows = parseProcessRows(processOutput);
    if (!rows.length) throw new CodexProcessError("无法读取进程列表。", 503);
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const panes = parseProcessPanes(paneResult.output);
    const topMemory = parseTopMemory(topResult);
    const candidates = rows.filter((row) => row.uid === this.uid && !row.state.startsWith("Z") && (isCodexExecutable(row) || isCodexApp(row)));
    const commands = new Map<number, string>();
    if (candidates.some(isCodexExecutable)) {
      const executablePids = candidates.filter(isCodexExecutable).map((row) => row.pid);
      for (let offset = 0; offset < executablePids.length; offset += 200) {
        const ids = executablePids.slice(offset, offset + 200).join(",");
        const output = await this.run("ps", ["-ww", "-p", ids, "-o", "pid=,command="]).catch(() => "");
        for (const line of output.split(/\r?\n/)) {
          const match = /^\s*(\d+)\s+(.+)$/.exec(line);
          if (match) commands.set(Number(match[1]), match[2]!);
        }
      }
    }
    const childrenByParent = new Map<number, ProcessRow[]>();
    for (const row of rows) {
      if (row.uid !== this.uid || row.state.startsWith("Z")) continue;
      const children = childrenByParent.get(row.parentPid) ?? [];
      children.push(row);
      childrenByParent.set(row.parentPid, children);
    }
    const memory = (row: ProcessRow): Pick<CodexProcessChild, "memoryBytes" | "memoryMetric"> =>
      topMemory.has(row.pid) ? { memoryBytes: topMemory.get(row.pid)!, memoryMetric: "footprint" }
        : { memoryBytes: row.rssBytes, memoryMetric: "rss" };
    const processes = candidates.map((row): CodexProcess => {
      const command = commands.get(row.pid);
      const mode = isCodexApp(row) ? "unknown" : commandMode(command);
      const matches = panes.filter((pane) => belongsToPane(row, pane, byPid));
      const pane = matches.length === 1 ? matches[0]! : null;
      const kind = isCodexApp(row) ? "app" : mode === "app-server" ? "app-server" : pane ? "tmux" : "other";
      const canTerminate = kind === "tmux" && mode === "interactive" && pane !== null && row.pid !== process.pid
        && row.processGroup > 0 && row.processGroup === row.foregroundGroup && !hasCodexParent(row, pane, byPid);
      const identity = createHmac("sha256", this.secret).update(JSON.stringify([
        row.uid, row.pid, row.parentPid, row.processGroup, row.foregroundGroup, row.tty, row.startedAt, row.name,
        command ?? null, pane ? [pane.sessionId, pane.sessionCreatedAt, pane.paneId, pane.panePid, pane.paneTty] : null,
      ])).digest("base64url");
      const descendants: CodexProcessChild[] = [];
      const queue = [...(childrenByParent.get(row.pid) ?? [])];
      const visited = new Set([row.pid]);
      while (queue.length && descendants.length < MAX_CHILDREN) {
        const child = queue.shift()!;
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        descendants.push({ pid: child.pid, parentPid: child.parentPid, name: child.name, ...memory(child) });
        queue.push(...(childrenByParent.get(child.pid) ?? []));
      }
      const startedAtMs = Date.parse(row.startedAt);
      return { pid: row.pid, parentPid: row.parentPid, name: row.name, kind, startedAt: row.startedAt,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null, cpuPercent: row.cpuPercent, ...memory(row),
        session: pane, children: descendants, childrenTruncated: queue.length > 0, canTerminate, identity };
    });
    processes.sort((left, right) => (right.memoryBytes ?? -1) - (left.memoryBytes ?? -1) || left.pid - right.pid);
    return { sampledAt: new Date().toISOString(), platform: this.platform,
      tmuxAvailable: paneResult.available && (!paneResult.output.trim() || panes.length > 0), processes };
  }

  private async current(pid: number, identity: string): Promise<CodexProcess> {
    if (!Number.isSafeInteger(pid) || pid < 2 || !/^[A-Za-z0-9_-]{43}$/.test(identity)) {
      throw new CodexProcessError("进程身份无效，请刷新后重试。", 400);
    }
    const snapshot = await this.snapshot(false);
    const current = snapshot.processes.find((candidate) => candidate.pid === pid);
    if (!current || current.identity !== identity) {
      this.invalidate();
      throw new CodexProcessError("进程已退出或身份发生变化，请刷新后重试。", 409);
    }
    return current;
  }

  async inspectMemory(pid: number, identity: string): Promise<CodexProcessMemory> {
    if (this.platform !== "darwin") throw new CodexProcessError("当前平台不支持查看此内存构成。", 501);
    if (this.inspectingMemory) throw new CodexProcessError("正在读取其他进程的内存构成，请稍后重试。", 429);
    this.inspectingMemory = true;
    try {
      await this.current(pid, identity);
      const output = await this.run("footprint", ["--format", "bytes", "--swapped", "-p", String(pid)]);
      const result = parseFootprint(output);
      await this.current(pid, identity);
      if (result.footprintBytes === null) throw new CodexProcessError("无法读取进程内存构成。", 503);
      return result;
    } finally { this.inspectingMemory = false; }
  }

  async terminate(pid: number, identity: string, isAuthorized: () => boolean): Promise<{ status: "exited" | "signal-sent" }> {
    if (this.terminating.has(pid)) throw new CodexProcessError("该进程的结束操作正在进行，请稍后刷新。", 409);
    this.terminating.add(pid);
    try {
      if (!isAuthorized()) throw new CodexProcessError("设备授权已失效。", 401);
      const current = await this.current(pid, identity);
      if (!current.canTerminate) throw new CodexProcessError("该进程不是可安全定位的前台 tmux Codex。", 409);
      if (!isAuthorized()) throw new CodexProcessError("设备授权已失效。", 401);
      try { this.signal(pid); }
      catch { throw new CodexProcessError("无法向该进程发送终止信号，请刷新后检查。", 409); }
      this.invalidate();
      for (const delay of [200, 400]) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, delay));
        try {
          const output = await this.run("ps", ["-ww", "-A", "-o", PROCESS_FORMAT]);
          const rows = parseProcessRows(output);
          if (!rows.length) return { status: "signal-sent" };
          const row = rows.find((candidate) => candidate.pid === pid);
          if (!row || row.startedAt !== current.startedAt || row.state.startsWith("Z")) return { status: "exited" };
        } catch { return { status: "signal-sent" }; }
      }
      return { status: "signal-sent" };
    } finally { this.terminating.delete(pid); }
  }
}
