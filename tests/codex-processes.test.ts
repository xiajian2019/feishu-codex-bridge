import { describe, expect, it } from "bun:test";
import { CodexProcessManager, parseFootprint, parseProcessPanes, parseProcessRows, parseTopMemory } from "../src/codex-processes.js";

const start = "Mon Oct 12 17:54:51 2026";
const rows = [
  `501 100 1 100 110 ttys002 Ss 1000 0.0 ${start} zsh`,
  `501 110 100 110 110 ttys002 S+ 1000 0.0 ${start} bash`,
  `501 120 110 110 110 ttys002 S+ 2000 1.5 ${start} codex`,
  `501 121 120 110 110 ttys002 S+ 400 0.0 ${start} codex`,
  `501 122 120 110 110 ttys002 S+ 300 0.0 ${start} node`,
  `501 190 1 190 0 ?? Ss 3000 2.0 ${start} codex`,
  `501 191 1 191 0 ?? S 1000 0.0 ${start} Codex (Aperitif)`,
  `501 192 1 192 0 ?? Z 0 0.0 ${start} codex`,
  `502 193 1 193 0 ?? S 1000 0.0 ${start} codex`,
].join("\n");
const pane = ["$5", "123", "1", "%8", "100", "/dev/ttys002", "work", "/private/work"].join("___BRIDGE_PANE___");
const footprint = [
  "      Dirty     (Swapped)         Clean   Reclaimable    Regions    Category",
  "1400 B  1200 B  0 B  0 B  10 MALLOC_SMALL",
  "800 B   700 B   0 B  0 B  3 MALLOC_LARGE",
  "2200 B  1900 B  0 B  0 B  13 TOTAL",
  "phys_footprint: 2200 B",
  "phys_footprint_peak: 6900 B",
].join("\n");

function fixture(options: { exitOnSignal?: boolean; footprint?: () => Promise<string> } = {}) {
  let currentRows = rows;
  let currentPanes = pane;
  let available = true;
  const signals: number[] = [];
  const run = async (command: string, args: string[]): Promise<string> => {
    if (command === "tmux") {
      if (!available) throw new Error("unavailable");
      return currentPanes;
    }
    if (command === "top") return "PID MEM\n120 500M\n190 2G\n191 70M\n";
    if (command === "footprint") return options.footprint ? options.footprint() : footprint;
    if (command === "ps" && args.includes("-A")) return currentRows;
    if (command === "ps" && args.includes("-p")) return [
      "120 /Applications/ChatGPT.app/Contents/Resources/codex --private-token secret-value",
      "121 /Applications/ChatGPT.app/Contents/Resources/codex exec",
      "190 /Users/example/CodexCLI.app/Contents/MacOS/codex app-server --private-token another-secret",
    ].join("\n");
    throw new Error("unexpected command");
  };
  const manager = new CodexProcessManager({ run, uid: 501, platform: "darwin", signal: (pid) => {
    signals.push(pid);
    if (options.exitOnSignal !== false) currentRows = currentRows.split("\n").filter((line) => !line.startsWith(`501 ${pid} `)).join("\n");
  } });
  return { manager, signals, setRows: (value: string) => { currentRows = value; }, setPanes: (value: string) => { currentPanes = value; }, setAvailable: (value: boolean) => { available = value; } };
}

describe("Codex process inventory", () => {
  it("parses macOS process names, memory units and independent pane identities", () => {
    expect(parseProcessRows(rows).find((item) => item.pid === 191)?.name).toBe("Codex (Aperitif)");
    expect(parseProcessPanes(pane)[0]).toMatchObject({ sessionId: "$5", sessionCreatedAt: 123, paneId: "%8", cwd: "/private/work" });
    expect(parseTopMemory("PID MEM\n120 500M\n190 2G\n").get(190)).toBe(2 * 1024 ** 3);
    expect(parseFootprint(footprint)).toMatchObject({ footprintBytes: 2200, peakBytes: 6900, compressedOrSwappedBytes: 1900 });
  });

  it("finds a wrapped foreground Codex, separates the daemon and excludes other users and zombies", async () => {
    const { manager } = fixture();
    const result = await manager.list();
    expect(result.processes.map((item) => item.pid)).toEqual([190, 120, 191, 121]);
    const interactive = result.processes.find((item) => item.pid === 120)!;
    expect(interactive).toMatchObject({ kind: "tmux", canTerminate: true, memoryMetric: "footprint", session: { sessionName: "work", paneId: "%8" } });
    expect(interactive.children.map((child) => child.pid)).toEqual([121, 122]);
    expect(result.processes.find((item) => item.pid === 121)?.canTerminate).toBe(false);
    expect(result.processes.find((item) => item.pid === 190)).toMatchObject({ kind: "app-server", session: null, canTerminate: false });
    expect(result.processes.find((item) => item.pid === 191)?.kind).toBe("app");
    expect(JSON.stringify(result)).not.toContain("secret-value");
  });

  it("does not authorize an ambiguous pane or an unavailable tmux server", async () => {
    const ambiguous = fixture();
    ambiguous.setPanes(`${pane}\n${["$6", "124", "2", "%8", "100", "/dev/ttys002", "linked", "/private/work"].join("___BRIDGE_PANE___")}`);
    expect((await ambiguous.manager.list()).processes.find((item) => item.pid === 120)).toMatchObject({ session: null, canTerminate: false });
    const unavailable = fixture();
    unavailable.setAvailable(false);
    const result = await unavailable.manager.list();
    expect(result.tmuxAvailable).toBe(false);
    expect(result.processes.find((item) => item.pid === 120)?.canTerminate).toBe(false);
  });

  it("returns memory breakdown only after revalidating the same process", async () => {
    const { manager } = fixture();
    const daemon = (await manager.list()).processes.find((item) => item.pid === 190)!;
    const result = await manager.inspectMemory(daemon.pid, daemon.identity);
    expect(result.categories).toEqual([
      { name: "MALLOC_SMALL", dirtyBytes: 1400, compressedOrSwappedBytes: 1200 },
      { name: "MALLOC_LARGE", dirtyBytes: 800, compressedOrSwappedBytes: 700 },
    ]);
    expect(result.sampledAt).toEqual(expect.any(String));
  });

  it("limits concurrent memory inspections", async () => {
    let release!: (value: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const blocked = new Promise<string>((resolve) => { release = resolve; });
    const { manager } = fixture({ footprint: async () => { markStarted(); return blocked; } });
    const daemon = (await manager.list()).processes.find((item) => item.pid === 190)!;
    const first = manager.inspectMemory(daemon.pid, daemon.identity);
    await started;
    await expect(manager.inspectMemory(daemon.pid, daemon.identity)).rejects.toThrow("正在读取其他进程");
    release(footprint);
    expect((await first).footprintBytes).toBe(2200);
  });
});

describe("Codex process termination", () => {
  it("signals only the selected process and verifies its exit", async () => {
    const { manager, signals } = fixture();
    const item = (await manager.list()).processes.find((candidate) => candidate.pid === 120)!;
    expect(await manager.terminate(item.pid, item.identity, () => true)).toEqual({ status: "exited" });
    expect(signals).toEqual([120]);
  });

  it("rejects reused PIDs, changed pane identity and unauthorized devices", async () => {
    const reused = fixture();
    const item = (await reused.manager.list()).processes.find((candidate) => candidate.pid === 120)!;
    reused.setRows(rows.replace(`501 120 110 110 110 ttys002 S+ 2000 1.5 ${start}`, "501 120 110 110 110 ttys002 S+ 2000 1.5 Tue Oct 13 17:54:51 2026"));
    await expect(reused.manager.terminate(120, item.identity, () => true)).rejects.toThrow("身份发生变化");
    expect(reused.signals).toEqual([]);
    const changedPane = fixture();
    const paneItem = (await changedPane.manager.list()).processes.find((candidate) => candidate.pid === 120)!;
    changedPane.setPanes(pane.replace("___BRIDGE_PANE___123___BRIDGE_PANE___", "___BRIDGE_PANE___124___BRIDGE_PANE___"));
    await expect(changedPane.manager.terminate(120, paneItem.identity, () => true)).rejects.toThrow("身份发生变化");
    await expect(changedPane.manager.terminate(120, paneItem.identity, () => false)).rejects.toThrow("授权已失效");
    expect(changedPane.signals).toEqual([]);
  });

  it("does not signal an app-server or an unknown process", async () => {
    const { manager, signals } = fixture();
    const daemon = (await manager.list()).processes.find((candidate) => candidate.pid === 190)!;
    await expect(manager.terminate(190, daemon.identity, () => true)).rejects.toThrow("不是可安全定位");
    expect(signals).toEqual([]);
  });

  it("rejects concurrent termination and does not claim exit when the process remains", async () => {
    const { manager, signals } = fixture({ exitOnSignal: false });
    const item = (await manager.list()).processes.find((candidate) => candidate.pid === 120)!;
    const first = manager.terminate(120, item.identity, () => true);
    await expect(manager.terminate(120, item.identity, () => true)).rejects.toThrow("正在进行");
    expect(await first).toEqual({ status: "signal-sent" });
    expect(signals).toEqual([120]);
  });

  it("rechecks authorization immediately before sending a signal", async () => {
    const { manager, signals } = fixture();
    const item = (await manager.list()).processes.find((candidate) => candidate.pid === 120)!;
    let checks = 0;
    await expect(manager.terminate(120, item.identity, () => ++checks === 1)).rejects.toThrow("授权已失效");
    expect(signals).toEqual([]);
  });
});
