import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, latestWebRelease, maxManifestBytes, maxWebBytes, revisionPattern, validWebAsset, verifyWebRelease, webAppId, webNativeApi, type SignedWebManifest, type WebManifest } from "../src/mobile-web-bundle.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const keys = process.env.BRIDGE_WEB_SIGNING_DIR || join(homedir(), ".config", "feishu-codex-bridge", "web-signing");
const builds = resolve(process.env.BRIDGE_WEB_BUILD_DIR || join(root, "dist/mobile-web-updates"));
const releases = resolve(process.env.BRIDGE_WEB_RELEASE_DIR || join(process.env.FEISHU_CODEX_BRIDGE_INSTALL_ROOT || root, "runtime/mobile-web-updates"));

async function initKey() {
  await mkdir(keys, { recursive: true, mode: 0o700 });
  const keyFile = join(keys, "private.pem");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  try { await writeFile(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const publicKey = createPublicKey(await readFile(keyFile)).export({ format: "der", type: "spki" });
  try { await writeFile(join(keys, "public.der"), publicKey, { flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(join(keys, "public.der"))).equals(publicKey)) throw error;
  }
  console.log("页面签名公钥指纹 " + digest(publicKey));
}

async function build(args: string[]) {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]!, value = args[i + 1];
    if (!["--notes", "--build", "--min-ios-build", "--min-android-build", "--min-bridge-protocol", "--features"].includes(name) || !value || options.has(name)) throw new Error("无效的构建参数 " + name);
    options.set(name, value);
  }
  const build = Number(options.get("--build") ?? Date.now());
  const notes = options.get("--notes")?.trim();
  if (!notes || notes.length > 2048 || !Number.isSafeInteger(build) || build < 1) throw new Error("请提供 --notes 和有效的构建号。");
  const privateKey = createPrivateKey(await readFile(join(keys, "private.pem")));
  const trusted = createPublicKey({ key: await readFile(join(keys, "public.der")), format: "der", type: "spki" });
  await mkdir(builds, { recursive: true });
  const stage = await mkdtemp(join(builds, ".build-"));
  try {
    const dir = join(stage, "mobile");
    const result = spawnSync(process.execPath, ["run", "--bun", "vite", "build", "--config", "web/vite.mobile.config.ts", "--outDir", dir], {
      cwd: root, stdio: "inherit", env: { ...process.env, BRIDGE_WEB_BUILD: String(build) },
    });
    if (result.error || result.status !== 0) throw result.error ?? new Error("手机前端构建失败。");
    const files: WebManifest["files"] = [];
    const chunks: Buffer[] = [];
    let size = 0;
    async function collect(relativeDir: string) {
      for (const entry of (await readdir(join(dir, relativeDir), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        const path = relativeDir ? relativeDir + "/" + entry.name : entry.name;
        // Vite also copies the server-hosted voice demo. It is served by /api/local-demos/, outside the signed App bundle.
        if (path === "llada-live" && entry.isDirectory()) continue;
        if (entry.isDirectory()) { await collect(path); continue; }
        if (path === "bridge-shell.json") continue;
        if (!entry.isFile() || !validWebAsset(path)) throw new Error("不支持的页面资源 " + path);
        const data = await readFile(join(dir, path));
        size += data.length;
        if (size > maxWebBytes) throw new Error("完整页面包超过 64 MiB。");
        files.push({ path, size: data.length, sha256: digest(data) }); chunks.push(data);
      }
    }
    await collect("");
    const manifest: WebManifest = { schema: 1, appId: webAppId, build, nativeApi: webNativeApi, minIosBuild: Number(options.get("--min-ios-build") ?? 1),
      minAndroidBuild: Number(options.get("--min-android-build") ?? 1), minBridgeProtocol: Number(options.get("--min-bridge-protocol") ?? 1),
      features: (options.get("--features") ?? "").split(",").filter(Boolean), notes, files };
    const raw = Buffer.from(JSON.stringify(manifest));
    const envelope = { manifest: raw.toString("base64"), signature: sign("sha256", raw, privateKey).toString("base64") };
    const payload = Buffer.concat(chunks);
    verifyWebRelease(envelope, payload, trusted);
    const revision = digest(raw);
    await rm(dir, { recursive: true });
    await writeFile(join(stage, "release.json"), JSON.stringify(envelope));
    await writeFile(join(stage, "payload.bin"), payload);
    await rename(stage, join(builds, revision));
    console.log("已构建页面版本 " + build + "，" + size + " 字节。\n发布命令：bun run mobile:web:publish " + revision);
    return { revision, manifest };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

async function acquirePublishLock(): Promise<() => Promise<void>> {
  const lock = join(releases, ".publish-lock"), ownerPath = join(lock, "owner.json"), token = randomUUID();
  const create = async () => {
    await mkdir(lock);
    try { await writeFile(ownerPath, JSON.stringify({ token, pid: process.pid }), { mode: 0o600, flag: "wx" }); }
    catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }
  };
  try { await create(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const guard = join(releases, ".publish-lock.reclaim");
    try { await mkdir(guard); } catch { throw new Error("页面资源发布正在进行中。"); }
    try {
      let owner: { pid?: number } | null = null;
      try { owner = JSON.parse(await readFile(ownerPath, "utf8")) as { pid?: number }; } catch { /* a writer may be creating its owner file */ }
      if (!owner?.pid || !Number.isSafeInteger(owner.pid) || owner.pid < 1) owner = null;
      let active = false;
      if (owner?.pid) {
        try { process.kill(owner.pid, 0); active = true; }
        catch (cause) { active = (cause as NodeJS.ErrnoException).code === "EPERM"; }
      }
      const recent = await stat(lock).then(info => Date.now() - info.mtimeMs < 300_000).catch(() => true);
      if (active || (!owner && recent)) throw new Error("页面资源发布正在进行中。");
      await rm(lock, { recursive: true, force: true });
      try { await create(); } catch { throw new Error("页面资源发布正在进行中。"); }
    } finally { await rm(guard, { recursive: true, force: true }); }
  }
  return async () => {
    try {
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { token?: string };
      if (owner.token === token) await rm(lock, { recursive: true, force: true });
    } catch { /* do not remove another publisher's lock */ }
  };
}

async function publish(revision?: string) {
  if (!revision || !revisionPattern.test(revision)) throw new Error("请指定构建输出的完整发布摘要。");
  const source = join(builds, revision);
  const key = createPublicKey({ key: await readFile(join(keys, "public.der")), format: "der", type: "spki" });
  await mkdir(releases, { recursive: true });
  const releaseLock = await acquirePublishLock();
  let stage: string | undefined;
  const pointer = join(releases, ".current-" + randomUUID());
  try {
    stage = await mkdtemp(join(releases, ".publish-"));
    for (const [name, limit] of [["release.json", maxManifestBytes * 2], ["payload.bin", maxWebBytes]] as const) {
      if ((await stat(join(source, name))).size > limit) throw new Error("发布文件过大。");
      await copyFile(join(source, name), join(stage, name));
    }
    const envelope = JSON.parse(await readFile(join(stage, "release.json"), "utf8")) as SignedWebManifest;
    const m = verifyWebRelease(envelope, await readFile(join(stage, "payload.bin")), key);
    if (digest(Buffer.from(envelope.manifest, "base64")) !== revision) throw new Error("发布摘要不匹配。");
    const current = await latestWebRelease(releases);
    if (current) {
      if (current.manifest === envelope.manifest) { console.log("此版本已经发布。"); return; }
      if (JSON.parse(Buffer.from(current.manifest, "base64").toString()).build >= m.build) throw new Error("新包构建号必须递增。");
    }
    const target = join(releases, revision);
    try { await rename(stage, target); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      verifyWebRelease(JSON.parse(await readFile(join(target, "release.json"), "utf8")), await readFile(join(target, "payload.bin")), key);
      if ((await readFile(join(target, "release.json"), "utf8")) !== JSON.stringify(envelope)) throw new Error("已存在不同的发布快照。");
    }
    await writeFile(pointer, revision + "\n", { flag: "wx" });
    await rename(pointer, join(releases, "current"));
    console.log("已发布页面版本 " + m.build + " 至 " + releases);
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    await rm(pointer, { force: true }); await releaseLock();
  }
}

// A managed release must be newer than both the current publication and the
// built-in resources last synced in this checkout. Devices still enforce their
// own higher watermark and verify the signature independently.
async function buildAndPublish(args: string[]) {
  if (args.length !== 2 || args[0] !== "--notes") throw new Error("请提供页面更新说明。");
  const latest = await latestWebRelease(releases);
  const previous = latest ? JSON.parse(Buffer.from(latest.manifest, "base64").toString("utf8")) as WebManifest : null;
  if (previous && (!Number.isSafeInteger(previous.build) || previous.build < 1)) throw new Error("当前页面发布版本无效。");
  let highest = previous?.build ?? 0;
  for (const path of ["dist/mobile/bridge-shell.json", "ios/App/App/public/bridge-shell.json", "android/app/src/main/assets/public/bridge-shell.json"]) {
    try {
      const shell = JSON.parse(await readFile(join(root, path), "utf8")) as { build?: unknown };
      if (typeof shell.build === "number" && Number.isSafeInteger(shell.build) && shell.build > 0) highest = Math.max(highest, shell.build);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const version = Math.max(Date.now(), highest + 1);
  if (!Number.isSafeInteger(version)) throw new Error("页面版本号已超出可用范围。");
  const result = await build([...args, "--build", String(version)]);
  await publish(result.revision);
}

try {
  const [cmd, ...args] = process.argv.slice(2).filter(a => a !== "--");
  if (cmd === "init-key") await initKey();
  else if (cmd === "build") await build(args);
  else if (cmd === "build-publish") await buildAndPublish(args);
  else if (cmd === "publish" && args.length === 1) await publish(args[0]);
  else throw new Error("用法：init-key | build --notes <更新内容> | build-publish --notes <更新内容> | publish <发布摘要>");
} catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
