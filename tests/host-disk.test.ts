import { afterEach, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostDiskError, HostDiskManager } from "../src/host-disk.js";

const cleanup: string[] = [];
afterEach(async () => { for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true }); });

async function file(path: string, size: number): Promise<void> {
  await writeFile(path, ""); await truncate(path, size);
}
async function waitFor(manager: HostDiskManager): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (manager.hasActiveOperations && Date.now() < deadline) await Bun.sleep(10);
  expect(manager.hasActiveOperations).toBe(false);
}

it("persists the largest files, excludes the other volume and symlinks, and never rescans on reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache"), external = join(system, "Volumes");
  await mkdir(join(system, "Documents"), { recursive: true });
  await mkdir(join(external, "ztdata"), { recursive: true });
  await file(join(system, "Documents", "medium.bin"), 2 * 1024 ** 2);
  await file(join(system, "Documents", "largest.bin"), 4 * 1024 ** 2);
  await file(join(system, "small.bin"), 1_000);
  await file(join(external, "ztdata", "external.bin"), 8 * 1024 ** 2);
  await symlink(join(external, "ztdata"), join(system, "external-link"));
  const manager = new HostDiskManager(data, [{ path: system, excluded: [external] }, { path: system, excluded: [external] }]);
  expect((await manager.status()).snapshot).toBeNull();
  manager.start(1024 ** 2, () => true);
  expect(() => manager.start(1024 ** 2, () => true)).toThrow(HostDiskError);
  await waitFor(manager);
  const first = await manager.status();
  expect(first.scan?.state).toBe("complete");
  expect(first.snapshot?.files.map((entry) => entry.path)).toEqual([
    join(system, "Documents", "largest.bin"), join(system, "Documents", "medium.bin"),
  ]);
  expect(first.snapshot?.scannedFiles).toBe(3);
  expect(first.snapshot?.matchedFiles).toBe(2);
  expect(JSON.parse(await readFile(join(data, "last-scan.json"), "utf8"))).toEqual(first.snapshot);
  await file(join(system, "Documents", "new.bin"), 10 * 1024 ** 2);
  const restarted = new HostDiskManager(data, [{ path: system, excluded: [external] }]);
  expect((await restarted.status()).snapshot).toEqual(first.snapshot);
  restarted.start(1024 ** 2, () => true);
  await waitFor(restarted);
  expect((await restarted.status()).snapshot?.files[0]?.path).toBe(join(system, "Documents", "new.bin"));
});

it("retains the completed result when cancelled or when authorization is revoked", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-cancel-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache");
  await mkdir(system); await file(join(system, "file.bin"), 2 * 1024 ** 2);
  const manager = new HostDiskManager(data, [{ path: system, excluded: [] }]);
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  const original = (await manager.status()).snapshot;
  manager.start(1024 ** 2, () => true); manager.cancel(); await waitFor(manager);
  expect((await manager.status()).scan?.state).toBe("cancelled");
  expect((await manager.status()).snapshot).toEqual(original);
  let authorized = true;
  manager.start(1024 ** 2, () => authorized); authorized = false; await waitFor(manager);
  expect((await manager.status()).scan).toMatchObject({ state: "failed", error: "设备授权已失效，扫描已停止。" });
  expect((await manager.status()).snapshot).toEqual(original);
  expect(() => manager.start(0, () => true)).toThrow(HostDiskError);
});

it("keeps only the largest 300 matches and can recover from a damaged cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-rank-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache");
  await mkdir(system);
  for (let index = 0; index < 305; index++) await file(join(system, `${index}.bin`), 1024 ** 2 + index);
  const manager = new HostDiskManager(data, [{ path: system, excluded: [] }]);
  let authorizationChecks = 0;
  const runningStatuses: Array<ReturnType<HostDiskManager["status"]>> = [];
  manager.start(1024 ** 2, () => {
    authorizationChecks++;
    if (authorizationChecks >= 3) runningStatuses.push(manager.status());
    return true;
  });
  await waitFor(manager);
  const result = (await manager.status()).snapshot!;
  const live = (await Promise.all(runningStatuses)).find((value) => value.scan?.state === "running" && value.scan.matchedFiles === 305);
  expect(live?.scan?.files).toHaveLength(300);
  expect(live?.scan?.files?.[0]?.path).toBe(join(system, "304.bin"));
  expect(authorizationChecks).toBeLessThan(30);
  expect(result.matchedFiles).toBe(305);
  expect((await readFile(join(data, "scan.txt"), "utf8")).trimEnd().split("\n")).toHaveLength(305);
  expect(result.files).toHaveLength(300);
  expect(result.files[0]?.path).toBe(join(system, "304.bin"));
  expect(result.files[299]?.path).toBe(join(system, "5.bin"));
  await writeFile(join(data, "last-scan.json"), "invalid");
  expect(await manager.status()).toMatchObject({ snapshot: null, warning: "无法读取上次扫描结果，可以重新扫描。" });
  await writeFile(join(data, "last-scan.json"), JSON.stringify({ version: 1, files: [] }));
  expect(await manager.status()).toMatchObject({ snapshot: null, warning: "无法读取上次扫描结果，可以重新扫描。" });
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  expect((await manager.status()).snapshot?.files).toHaveLength(300);
});

it("exposes ranked matches while scanning and only replaces the prior snapshot after completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-live-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache"), external = join(system, "Volumes");
  await mkdir(system); await mkdir(join(external, "ztdata"), { recursive: true });
  await file(join(system, "old.bin"), 2 * 1024 ** 2);
  await file(join(external, "ztdata", "external.bin"), 9 * 1024 ** 2);
  const manager = new HostDiskManager(data, [{ path: system, excluded: [external] }]);
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  const previous = await readFile(join(data, "last-scan.json"), "utf8");
  await file(join(system, "new.bin"), 4 * 1024 ** 2);
  let checks = 0;
  let oldDuringScan = "";
  const observed: Array<ReturnType<HostDiskManager["status"]>> = [];
  manager.start(1024 ** 2, () => {
    checks++;
    if (checks >= 3) {
      if (!observed.length) oldDuringScan = readFileSync(join(data, "last-scan.json"), "utf8");
      observed.push(manager.status());
    }
    return true;
  });
  await waitFor(manager);
  const states = await Promise.all(observed);
  const live = states.find((value) => value.scan?.state === "running" && value.scan.files?.length === 2);
  expect(live?.scan).toMatchObject({ state: "running", scannedFiles: 2, matchedFiles: 2 });
  expect(live?.scan?.files?.map((entry) => entry.path)).toEqual([join(system, "new.bin"), join(system, "old.bin")]);
  expect(oldDuringScan).toBe(previous);
  const completed = await manager.status();
  expect(completed.scan?.state).toBe("complete");
  expect(completed.snapshot?.files.map((entry) => entry.path)).toEqual([join(system, "new.bin"), join(system, "old.bin")]);
});

it("accepts the 500 MB threshold as 500,000,000 bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-500mb-")); cleanup.push(root);
  const system = join(root, "system"); await mkdir(system);
  await file(join(system, "below.bin"), 499_999_999);
  await file(join(system, "match.bin"), 500_000_000);
  const manager = new HostDiskManager(join(root, "cache"), [{ path: system, excluded: [] }]);
  manager.start(500_000_000, () => true); await waitFor(manager);
  expect((await manager.status()).snapshot?.files.map((entry) => entry.path)).toEqual([join(system, "match.bin")]);
});

it("appends matches as text before completion and restores them after an interrupted scan without walking the disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-text-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache"), log = join(data, "scan.txt");
  const roots = [{ path: system, excluded: [] }];
  await mkdir(join(system, "more"), { recursive: true });
  const first = join(system, "first\nfile.bin"), second = join(system, "more", "second.bin");
  await file(first, 2 * 1024 ** 2);
  const initial = new HostDiskManager(data, roots);
  initial.start(1024 ** 2, () => true); await waitFor(initial);
  const snapshot = (await initial.status()).snapshot;
  await file(second, 3 * 1024 ** 2);
  await mkdir(join(system, "more", "end"));
  await file(join(system, "more", "end", "small"), 10);
  let batches = 0;
  let prefix = "";
  const manager = new HostDiskManager(data, roots, { onBatchRead: async () => {
    if (++batches === 2) prefix = await readFile(log, "utf8");
    if (batches === 3) manager.cancel();
  } });
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  const lines = await readFile(log, "utf8");
  expect(prefix.trimEnd().split("\n")).toHaveLength(1);
  expect(prefix).toContain("first\\nfile.bin");
  expect(lines.startsWith(prefix)).toBe(true);
  expect(lines.trimEnd().split("\n")).toHaveLength(2);
  expect((await stat(log)).mode & 0o777).toBe(0o600);
  const stopped = await manager.status();
  expect(stopped.scan?.state).toBe("cancelled");
  expect(stopped.scan?.files?.map(item => item.path)).toEqual([second, first]);
  expect(stopped.snapshot).toEqual(snapshot);

  // A crash may leave a torn final line. The preceding records remain usable.
  await appendFile(log, '{"path":"incomplete');
  await file(join(system, "never-scanned.bin"), 8 * 1024 ** 2);
  const restarted = new HostDiskManager(data, roots);
  const restored = await restarted.status();
  expect(restored.scan).toMatchObject({ state: "interrupted", startedAt: stopped.scan!.startedAt, matchedFiles: 2, files: stopped.scan!.files });
  expect(restored.snapshot).toEqual(snapshot);
  expect(restarted.hasActiveOperations).toBe(false);
  const intent = await restarted.prepareDelete({ path: second, source: "current", resultAt: restored.scan!.startedAt }, () => true);
  expect((await restarted.deleteFile(intent.token, () => true)).cacheUpdated).toBe(true);
  const again = new HostDiskManager(data, roots);
  expect((await again.status()).scan?.files?.map(item => item.path)).toEqual([first]);
  again.start(1024 ** 2, () => true); await waitFor(again);
  const finished = await new HostDiskManager(data, roots).status();
  expect(finished.scan).toBeNull();
  expect(finished.snapshot?.files.map(item => item.path)).toEqual([join(system, "never-scanned.bin"), first]);
});

it("discards a revoked scan's text and keeps the last completed ranking", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-revoke-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache");
  const roots = [{ path: system, excluded: [] }];
  await mkdir(join(system, "more"), { recursive: true });
  await file(join(system, "old.bin"), 2 * 1024 ** 2);
  const initial = new HostDiskManager(data, roots);
  initial.start(1024 ** 2, () => true); await waitFor(initial);
  const snapshot = (await initial.status()).snapshot;
  await file(join(system, "more", "new.bin"), 3 * 1024 ** 2);
  let authorized = true, batches = 0;
  const manager = new HostDiskManager(data, roots, { onBatchRead: async () => {
    if (++batches === 2) authorized = false;
  } });
  manager.start(1024 ** 2, () => authorized); await waitFor(manager);
  expect((await manager.status()).scan).toMatchObject({ state: "failed", files: [] });
  expect(await new HostDiskManager(data, roots).status()).toMatchObject({ scan: null, snapshot });
  await expect(stat(join(data, "scan.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not lose a completed ranking when the scan text cannot be written or read", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-no-text-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache");
  const roots = [{ path: system, excluded: [] }];
  await mkdir(system); await file(join(system, "large.bin"), 2 * 1024 ** 2);
  const manager = new HostDiskManager(data, roots);
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  const snapshot = (await manager.status()).snapshot;
  const path = join(data, "scan.txt");
  await rm(path); await mkdir(path);
  manager.start(1024 ** 2, () => true); await waitFor(manager);
  const failed = await manager.status();
  expect(failed.scan?.state).toBe("failed");
  expect(failed.scan?.error).toContain("scan.txt");
  expect(failed.snapshot).toEqual(snapshot);
  const restored = await new HostDiskManager(data, roots).status();
  expect(restored.snapshot).toEqual(snapshot);
  expect(restored.warning).toContain("scan.txt");
});
