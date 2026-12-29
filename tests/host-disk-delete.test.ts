import { afterEach, expect, it } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostDiskManager, type HostDiskDeleteSelection } from "../src/host-disk.js";

const cleanup: string[] = [];
afterEach(async () => { for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true }); });
const minimum = 1024 ** 2;
async function makeFile(path: string, size = 2 * minimum): Promise<void> { await writeFile(path, ""); await truncate(path, size); }
async function waitFor(manager: HostDiskManager): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (manager.hasActiveOperations && Date.now() < deadline) await Bun.sleep(10);
  expect(manager.hasActiveOperations).toBe(false);
}
async function fixture(options?: { onBatchRead?: () => Promise<void> }) {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-delete-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache"), external = join(system, "Volumes", "ztdata");
  await mkdir(join(system, "Documents"), { recursive: true }); await mkdir(external, { recursive: true });
  const path = join(system, "Documents", "--large $(false).bin"), outside = join(external, "outside.bin");
  await makeFile(path); await makeFile(outside, 3 * minimum);
  const manager = new HostDiskManager(data, [{ path: system, excluded: [join(system, "Volumes")] }], options);
  manager.start(minimum, () => true); await waitFor(manager);
  const snapshot = (await manager.status()).snapshot!;
  const selection: HostDiskDeleteSelection = { source: "previous", resultAt: snapshot.finishedAt, path };
  return { root, system, data, external, path, outside, manager, snapshot, selection };
}

it("requires confirmation before rm -rf, updates the saved ranking, and cannot reuse a token", async () => {
  const { manager, path, outside, data, selection } = await fixture();
  const intent = await manager.prepareDelete(selection, () => true);
  expect(intent.legacySnapshot).toBe(false);
  expect((await lstat(path)).isFile()).toBe(true);
  expect((await manager.status()).snapshot?.files).toHaveLength(1);
  expect(await manager.deleteFile(intent.token, () => true)).toEqual({ status: "deleted", cacheUpdated: true });
  expect(await lstat(path).catch(() => null)).toBeNull();
  expect((await lstat(outside)).isFile()).toBe(true);
  expect((await manager.status()).snapshot).toMatchObject({ matchedFiles: 0, files: [] });
  expect(JSON.parse(await readFile(join(data, "last-scan.json"), "utf8"))).toMatchObject({ matchedFiles: 0, files: [] });
  await expect(manager.deleteFile(intent.token, () => true)).rejects.toMatchObject({ statusCode: 409 });
});

it("rejects a file replaced after confirmation was prepared, even with the same size and modification time", async () => {
  const { manager, path, selection, system } = await fixture();
  const intent = await manager.prepareDelete(selection, () => true);
  const original = await lstat(path);
  const replacement = join(system, "replacement.bin");
  await makeFile(replacement); await utimes(replacement, original.atime, original.mtime); await rename(replacement, path);
  await expect(manager.deleteFile(intent.token, () => true)).rejects.toMatchObject({ statusCode: 409 });
  expect((await lstat(path)).isFile()).toBe(true);
});

it("never recursively removes a directory substituted for the chosen file", async () => {
  const { manager, path, selection, system } = await fixture();
  const intent = await manager.prepareDelete(selection, () => true);
  await rename(path, join(system, "kept-original.bin"));
  await mkdir(path); const sentinel = join(path, "keep.txt"); await writeFile(sentinel, "keep");
  await expect(manager.deleteFile(intent.token, () => true)).rejects.toMatchObject({ statusCode: 409 });
  expect(await readFile(sentinel, "utf8")).toBe("keep");
});

it("rejects an excluded volume even if a cache entry is forged", async () => {
  const { manager, data, outside, snapshot } = await fixture();
  await expect(manager.prepareDelete({ source: "previous", resultAt: snapshot.finishedAt, path: outside }, () => true)).rejects.toMatchObject({ statusCode: 409 });
  const forged = { ...snapshot, files: [{ path: outside, sizeBytes: 3 * minimum, modifiedAt: (await lstat(outside)).mtime.toISOString() }] };
  await writeFile(join(data, "last-scan.json"), JSON.stringify(forged));
  await expect(manager.prepareDelete({ source: "previous", resultAt: snapshot.finishedAt, path: outside }, () => true)).rejects.toMatchObject({ statusCode: 403 });
  expect((await lstat(outside)).isFile()).toBe(true);
});

it("rejects revoked authorization and a parent directory replaced by a symlink", async () => {
  const { manager, root, system, path, selection } = await fixture();
  let authorized = true;
  const revoked = await manager.prepareDelete(selection, () => authorized);
  authorized = false;
  await expect(manager.deleteFile(revoked.token, () => true)).rejects.toMatchObject({ statusCode: 401 });
  expect((await lstat(path)).isFile()).toBe(true);
  const intent = await manager.prepareDelete(selection, () => true);
  const other = join(root, "other"); await mkdir(other); await makeFile(join(other, "--large $(false).bin"));
  await rename(join(system, "Documents"), join(system, "held"));
  await symlink(other, join(system, "Documents"));
  await expect(manager.deleteFile(intent.token, () => true)).rejects.toMatchObject({ statusCode: 409 });
  expect((await lstat(join(other, "--large $(false).bin"))).isFile()).toBe(true);
});

it("supports old cached results without file identities by rechecking before confirmation", async () => {
  const { manager, data, snapshot, path, selection } = await fixture();
  const legacy = { ...snapshot, files: snapshot.files.map(({ identity: _identity, ...file }) => file) };
  await writeFile(join(data, "last-scan.json"), JSON.stringify(legacy));
  const intent = await manager.prepareDelete(selection, () => true);
  expect(intent.legacySnapshot).toBe(true);
  expect(await manager.deleteFile(intent.token, () => true)).toEqual({ status: "deleted", cacheUpdated: true });
  expect(await lstat(path).catch(() => null)).toBeNull();
});

it("does not reintroduce a deleted file from an in-flight scan batch", async () => {
  let shouldPause = false;
  let resume!: () => void;
  let ready!: () => void;
  const paused = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const { manager, path, selection } = await fixture({ onBatchRead: async () => {
    if (shouldPause) { shouldPause = false; ready(); await gate; }
  } });
  shouldPause = true;
  manager.start(minimum, () => true);
  try {
    await paused;
    const intent = await manager.prepareDelete(selection, () => true);
    expect(await manager.deleteFile(intent.token, () => true)).toEqual({ status: "deleted", cacheUpdated: true });
    expect(await lstat(path).catch(() => null)).toBeNull();
  } finally {
    resume();
    await waitFor(manager);
  }
  expect((await manager.status()).snapshot).toMatchObject({ matchedFiles: 0, files: [] });
});

it("reports success accurately when deletion succeeds but the cached result cannot be updated", async () => {
  const { manager, data, path, selection } = await fixture();
  const intent = await manager.prepareDelete(selection, () => true);
  await rename(data, `${data}-saved`); await writeFile(data, "not a directory");
  expect(await manager.deleteFile(intent.token, () => true)).toEqual({ status: "deleted", cacheUpdated: false });
  expect(await lstat(path).catch(() => null)).toBeNull();
});

it("rejects a scanned file replaced before opening confirmation, even if its visible metadata matches", async () => {
  const { manager, path, selection, system } = await fixture();
  const original = await lstat(path);
  const replacement = join(system, "same-metadata.bin");
  await makeFile(replacement); await utimes(replacement, original.atime, original.mtime); await rename(replacement, path);
  await expect(manager.prepareDelete(selection, () => true)).rejects.toMatchObject({ statusCode: 409 });
  expect((await lstat(path)).isFile()).toBe(true);
});

it("deletes a live scan result and keeps the final ranking consistent", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-disk-live-delete-")); cleanup.push(root);
  const system = join(root, "system"), data = join(root, "cache"); await mkdir(system);
  for (let index = 0; index < 40; index++) await makeFile(join(system, `${index}.bin`));
  let batches = 0;
  let resume!: () => void;
  let ready!: () => void;
  const paused = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const manager = new HostDiskManager(data, [{ path: system, excluded: [] }], { onBatchRead: async () => {
    if (++batches === 2) { ready(); await gate; }
  } });
  manager.start(minimum, () => true);
  let removedPath = "";
  try {
    await paused;
    const state = await manager.status();
    const first = state.scan?.files?.[0];
    expect(first).toBeDefined();
    removedPath = first!.path;
    const intent = await manager.prepareDelete({ source: "current", resultAt: state.scan!.startedAt, path: removedPath }, () => true);
    expect(await manager.deleteFile(intent.token, () => true)).toEqual({ status: "deleted", cacheUpdated: true });
    expect((await manager.status()).scan?.files?.some((file) => file.path === removedPath)).toBe(false);
  } finally {
    resume(); await waitFor(manager);
  }
  const final = (await manager.status()).snapshot!;
  expect(final.matchedFiles).toBe(39);
  expect(final.files.some((file) => file.path === removedPath)).toBe(false);
  expect(await lstat(removedPath).catch(() => null)).toBeNull();
});
