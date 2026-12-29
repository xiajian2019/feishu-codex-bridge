import { describe, expect, it, mock } from "bun:test";
import { HostProcessError, HostProcessMonitor, parseHostFileTable, parseHostSwap, parseHostTopMemory, parseHostVmStat, redactHostProcessText } from "../src/host-processes.js";

const started = "2026-12-26 12:00:00";
const rows = [
  { pid: 20, parentPid: 1, name: "model-server", user: "alice", started, state: "running", cpu: 135.5, memRss: 1024, memVsz: 4096, command: "model-server", path: "/usr/bin", params: "--token secret --model test.gguf", cpuTime: 13 },
  { pid: 30, parentPid: 20, name: "worker", user: "alice", started, state: "sleeping", cpu: 0, memRss: 2048, memVsz: 4096, command: "worker", path: "/usr/bin", params: "", cpuTime: 0 },
];

function sources(top: (signal?: AbortSignal) => Promise<string | null> = async () => "PID MEM\n20 3M\n", fileTable: string | null = "22000\n245760\n") {
  const readProcesses = mock(async () => ({ all: rows.length, running: 1, blocked: 0, sleeping: 1, unknown: 0, list: rows } as never));
  const signal = mock((_pid: number, _signal: "SIGKILL") => {});
  let psOutput: string | null = "20 1 501 S Sat Dec 26 12:00:00 2026 /usr/bin/model-server";
  const readCommand = mock(async (file: string, _args: string[], signal?: AbortSignal) => {
    if (file.endsWith("top")) return top(signal);
    if (file.endsWith("vm_stat")) return "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down: 3.\nPages occupied by compressor: 5.\n";
    if (file.endsWith("sysctl")) return _args.includes("kern.num_files") ? fileTable : "total = 1024.00M  used = 256.00M  free = 768.00M";
    if (file.endsWith("lsof")) return "p20\nn/tmp/model\n";
    if (file.endsWith("/ps")) return psOutput;
    return null;
  });
  const monitor = new HostProcessMonitor({
    platform: "darwin", hostname: () => "fixture",
    cpu: async () => ({ currentLoad: 35, currentLoadUser: 30, currentLoadSystem: 5, cpus: [{}, {}] } as never),
    memory: async () => ({ total: 8 * 1024 ** 3, active: 4 * 1024 ** 3, available: 4 * 1024 ** 3 } as never),
    processes: readProcesses, command: readCommand, signal,
  });
  return { monitor, readProcesses, readCommand, signal, setPsOutput: (value: string | null) => { psOutput = value; } };
}

describe("host process snapshots", () => {
  it("parses macOS metrics without mixing unavailable footprint with RSS", () => {
    expect([...parseHostTopMemory("PID MEM\n20 1.5G+\n30 N/A\n40 12M\n")]).toEqual([[20, 1.5 * 1024 ** 3], [40, 12 * 1024 ** 2]]);
    expect(parseHostVmStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down: 3.\nPages occupied by compressor: 5.\n"))
      .toEqual({ wiredBytes: 49152, compressedBytes: 81920 });
    expect(parseHostVmStat("")).toEqual({ wiredBytes: null, compressedBytes: null });
    expect(parseHostSwap("total = 1024.00M  used = 256.00M  free = 768.00M"))
      .toEqual({ totalBytes: 1024 ** 3, usedBytes: 256 * 1024 ** 2 });
  });

  it("parses the system file table precisely and reports unavailable data", () => {
    expect(parseHostFileTable("22000\n245760\n", "darwin")).toEqual({ used: "22000", limit: "245760" });
    expect(parseHostFileTable("120 20 9223372036854775807\n", "linux"))
      .toEqual({ used: "100", limit: "9223372036854775807" });
    expect(parseHostFileTable("0\n100\n", "darwin")).toEqual({ used: "0", limit: "100" });
    for (const [output, platform] of [["", "darwin"], ["1\n0", "darwin"], ["bad\n100", "darwin"], ["1 2 100", "linux"], ["1 100", "win32"]]) {
      expect(parseHostFileTable(output!, platform!)).toBeNull();
    }
  });

  it("masks common secrets and URL credentials without changing useful model arguments", () => {
    const text = redactHostProcessText("--token secret --model test.gguf --password='two words' API_KEY=hidden https://alice:pass@example.com/path?key=secret");
    expect(text).toContain("--model test.gguf");
    for (const value of ["secret", "two words", "hidden", "alice:pass"]) expect(text).not.toContain(value);
  });

  it("shares one active collection and keeps missing footprint values explicit", async () => {
    let finishTop!: (value: string) => void;
    const top = new Promise<string>((resolve) => { finishTop = resolve; });
    const { monitor, readProcesses } = sources(() => top);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = monitor.snapshot(firstController.signal);
    const second = monitor.snapshot(secondController.signal);
    firstController.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    finishTop("PID MEM\n20 3M\n");
    const result = await second;
    expect(readProcesses).toHaveBeenCalledTimes(1);
    expect(result.fileTable).toEqual({ used: "22000", limit: "245760" });
    expect(result.processes[0]).toMatchObject({ pid: 20, rssBytes: 1024 * 1024, footprintBytes: 3 * 1024 * 1024 });
    expect(result.processes[1]).toMatchObject({ pid: 30, rssBytes: 2048 * 1024, footprintBytes: null });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect((await monitor.snapshot()).sampledAt).toBe(result.sampledAt);
    expect(readProcesses).toHaveBeenCalledTimes(1);
  });

  it("keeps other metrics available if the system file table cannot be read", async () => {
    const { monitor } = sources(undefined, null);
    const result = await monitor.snapshot();
    expect(result.fileTable).toBeNull();
    expect(result.processes).toHaveLength(2);
    expect(result.memory.totalBytes).toBe(8 * 1024 ** 3);
  });

  it("cancels the owned top sampler when its last viewer leaves", async () => {
    let aborted = false;
    const { monitor } = sources((signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => { aborted = true; resolve(null); }, { once: true });
    }));
    const controller = new AbortController();
    const pending = monitor.snapshot(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted).toBe(true);
  });

  it("checks process identity before returning sanitized details", async () => {
    const { monitor } = sources();
    const snapshot = await monitor.snapshot();
    const detail = await monitor.detail(20, started);
    expect(detail).toMatchObject({ process: { pid: 20, footprintBytes: 3 * 1024 ** 2 }, cwd: "/tmp/model", children: [{ pid: 30, name: "worker" }] });
    expect(detail.arguments).toContain("--model test.gguf");
    expect(detail.arguments).not.toContain("secret");
    expect(snapshot.processes).toHaveLength(2);
    await expect(monitor.detail(20, "2026-12-26 11:59:00")).rejects.toBeInstanceOf(HostProcessError);
  });
});


describe("host process forced termination", () => {
  it("checks the selected native identity and sends SIGKILL only to that PID", async () => {
    const { monitor, readProcesses, signal } = sources();
    await monitor.snapshot();
    const detail = await monitor.detail(20, started);
    expect(detail.terminationIdentity).toMatch(/^[0-9a-f]{64}$/);
    expect(await monitor.terminate(20, detail.terminationIdentity!, () => true)).toEqual({ status: "signal-sent" });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledWith(20, "SIGKILL");
    await monitor.snapshot();
    expect(readProcesses).toHaveBeenCalledTimes(3);
  });

  it("refuses changed, missing and invalid identities before sending a signal", async () => {
    const { monitor, signal, setPsOutput } = sources();
    const identity = (await monitor.detail(20, started)).terminationIdentity!;
    setPsOutput("20 1 501 S Sat Dec 26 12:00:01 2026 /usr/bin/model-server");
    await expect(monitor.terminate(20, identity, () => true)).rejects.toMatchObject({ statusCode: 409 });
    setPsOutput("20 1 501 S Sat Dec 26 12:00:00 2026 /usr/bin/another");
    await expect(monitor.terminate(20, identity, () => true)).rejects.toMatchObject({ statusCode: 409 });
    setPsOutput(null);
    await expect(monitor.terminate(20, identity, () => true)).rejects.toMatchObject({ statusCode: 409 });
    expect((await monitor.detail(20, started)).terminationIdentity).toBeNull();
    await expect(monitor.terminate(20, "bad", () => true)).rejects.toMatchObject({ statusCode: 400 });
    await expect(monitor.terminate(1, identity, () => true)).rejects.toMatchObject({ statusCode: 400 });
    await expect(monitor.terminate(process.pid, identity, () => true)).rejects.toMatchObject({ statusCode: 400 });
    expect(signal).not.toHaveBeenCalled();
  });

  it("rechecks device authorization immediately before sending the signal", async () => {
    const { monitor, signal } = sources();
    const identity = (await monitor.detail(20, started)).terminationIdentity!;
    let calls = 0;
    await expect(monitor.terminate(20, identity, () => ++calls === 1)).rejects.toMatchObject({ statusCode: 401 });
    expect(signal).not.toHaveBeenCalled();
  });

  it("reports permission and already-exited errors from the operating system", async () => {
    for (const [code, statusCode] of [["EPERM", 403], ["ESRCH", 404], ["EIO", 503]] as const) {
      const { monitor, signal } = sources();
      const identity = (await monitor.detail(20, started)).terminationIdentity!;
      signal.mockImplementationOnce(() => { throw Object.assign(new Error("signal failed"), { code }); });
      await expect(monitor.terminate(20, identity, () => true)).rejects.toMatchObject({ statusCode });
    }
  });

  it("does not cache an older snapshot that completes after termination", async () => {
    let finishTop!: (value: string) => void;
    let reads = 0;
    const { monitor, readProcesses } = sources(() => ++reads === 1
      ? new Promise<string>((resolve) => { finishTop = resolve; }) : Promise.resolve("PID MEM\n20 3M\n"));
    const oldSnapshot = monitor.snapshot();
    const identity = (await monitor.detail(20, started)).terminationIdentity!;
    await monitor.terminate(20, identity, () => true);
    finishTop("PID MEM\n20 3M\n");
    await oldSnapshot;
    await monitor.snapshot();
    expect(readProcesses).toHaveBeenCalledTimes(3);
    expect(reads).toBe(2);
  });
});
