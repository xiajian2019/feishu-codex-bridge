import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { promisify } from "node:util";
import { parseProcessRows } from "./codex-processes.js";
import type { CodexHistoryHome } from "./codex-history.js";
import type { readSessionPane } from "./tmux-dashboard.js";

export type SessionPane = Awaited<ReturnType<typeof readSessionPane>>;
export interface ForegroundWriter {
  pid: number;
  startedAt: string;
  homeId: string;
  paths: string[];
}

// tmux may report the foreground group leader (e.g. a bash launcher)
// while its Codex child owns the interactive UI.
const launchers = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "node"]);

export function foregroundProcess(rows: string, pane: SessionPane, uid: number): Pick<ForegroundWriter, "pid" | "startedAt"> | null {
  const wrapped = pane.command !== "codex";
  if (wrapped && !launchers.has(pane.command)) return null;
  const processes = new Map(parseProcessRows(rows).map(row => [row.pid, row]));
  const tty = pane.tty.replace(/^\/dev\//, "");
  const root = processes.get(pane.panePid);
  if (!root || root.foregroundGroup <= 0) return null;
  const candidates = [...processes.values()].filter(row => {
    if (row.name !== "codex" || row.processGroup !== root.foregroundGroup) return false;
    const seen = new Set<number>();
    let current = processes.get(row.pid);
    while (current && !seen.has(current.pid)) {
      if (current.uid !== uid || current.tty !== tty || current.foregroundGroup !== row.processGroup
          || /^[ZT]/.test(current.state)) return false;
      if (current.pid === pane.panePid) return true;
      seen.add(current.pid);
      current = processes.get(current.parentPid);
    }
    return false;
  });
  if (candidates.length !== 1) return null;
  const candidate = candidates[0]!;
  if (wrapped) {
    // Membership alone is insufficient. The reported launcher must be an
    // ancestor in this pane and the leader of the same foreground group.
    let current = candidate;
    while (current.pid !== candidate.processGroup) {
      if (current.pid === pane.panePid) return null;
      const parent = processes.get(current.parentPid);
      if (!parent || parent.processGroup !== candidate.processGroup || !launchers.has(parent.name)) return null;
      current = parent;
    }
    if (current.name !== pane.command) return null;
  }
  return { pid: candidate.pid, startedAt: candidate.startedAt };
}

// Inspect only writable descriptor names, never file contents. A filename is
// opaque: the only source of a thread id is the official app-server response.
export function writableSessionPaths(output: string, pid: number): string[] {
  const paths = new Set<string>();
  let processMatches = false, numbered = false, writable = false, regular = false;
  for (const field of output.split("\0")) {
    const part = field.replace(/^\n/, "");
    switch (part[0]) {
      case "p": processMatches = part === "p" + pid; numbered = false; break;
      case "f": numbered = /^f\d+$/.test(part); regular = writable = false; break;
      case "a": writable = part === "aw" || part === "au"; break;
      case "t": regular = part === "tREG"; break;
      case "n": {
        const path = part.slice(1);
        if (processMatches && numbered && writable && regular && isAbsolute(path)
            && path.includes(sep + "sessions" + sep) && normalize(path) === path) paths.add(path);
        break;
      }
    }
  }
  return [...paths].sort();
}

const execute = promisify(execFile);
/** A new CLI may not have persisted a thread yet. Its TTY and foreground
 * process can still be checked without looking at arguments or credentials. */
export async function liveCodexProcess(pane: SessionPane, signal: AbortSignal) {
  const uid = process.getuid?.();
  if (uid === undefined || signal.aborted || (pane.command !== "codex" && !launchers.has(pane.command))
      || !/^\/dev\/(?:tty[\w.-]+|pts\/\d+)$/.test(pane.tty)) return null;
  try {
    const rows = await execute("ps", ["-ww", "-t", pane.tty.slice(5), "-o",
      "uid=,pid=,ppid=,pgid=,tpgid=,tty=,state=,rss=,%cpu=,lstart=,ucomm="],
      { env: { ...process.env, LC_ALL: "C" }, signal, timeout: 2500, maxBuffer: 512 * 1024 });
    return foregroundProcess(rows.stdout, pane, uid);
  } catch {
    return null;
  }
}

export async function foregroundWriter(
  pane: SessionPane, homes: CodexHistoryHome[], signal: AbortSignal,
): Promise<ForegroundWriter | null> {
  if (!homes.length) return null;
  const current = await liveCodexProcess(pane, signal);
  if (!current) return null;
  const options = { env: { ...process.env, LC_ALL: "C" }, timeout: 3000, maxBuffer: 4 * 1024 * 1024, signal };
  try {
    const result = await execute(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
      ["-nP", "-p", String(current.pid), "-F0pfatn"], options);
    const paths = writableSessionPaths(result.stdout, current.pid);
    if (!paths.length) return null;
    const roots = await Promise.all(homes.map(async home => ({
      home, root: await realpath(join(home.path, "sessions")).catch(() => null),
    })));
    const matches = roots.filter(({ root }) => root && paths.every(path => path.startsWith(root + sep)));
    if (matches.length !== 1) return null;
    return { pid: current.pid, startedAt: current.startedAt, homeId: matches[0]!.home.id, paths };
  } catch {
    // A host without local process access still supports explicit history lookup.
    return null;
  }
}
