import { expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StateDatabase } from "../src/db.js";
import { verifyWebRelease, type SignedWebManifest } from "../src/mobile-web-bundle.js";
import { DashboardServer } from "../src/web.js";
import { WebPairingAuth } from "../src/web-auth.js";

test("managed Web releases are authorized, published atomically, and downloadable by both paired platforms", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-managed-web-api-"));
  const signing = join(root, "signing"), releases = join(root, "releases"), builds = join(root, "builds");
  await mkdir(signing);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  await writeFile(join(signing, "private.pem"), pair.privateKey.export({ format: "pem", type: "pkcs8" }));
  await writeFile(join(signing, "public.der"), pair.publicKey.export({ format: "der", type: "spki" }));
  const originalSigning = process.env.BRIDGE_WEB_SIGNING_DIR, originalBuilds = process.env.BRIDGE_WEB_BUILD_DIR;
  process.env.BRIDGE_WEB_SIGNING_DIR = signing;
  process.env.BRIDGE_WEB_BUILD_DIR = builds;
  const source = resolve(import.meta.dir, "..");
  const db = new StateDatabase(":memory:");
  const app = db.createMobileApp({ name: "bjump", enabled: true,
    ios: { app_store_name: "bjump", source_path: source, project_path: join(root, "App.xcodeproj"), build_directory: join(root, "ios-build"),
      public_directory: join(root, "public"), bundle_id: "dev.feishu.codex.bridge", team_id: "TESTTEAM01", scheme: "App",
      configuration: "Release", target_name: "App", info_plist_path: "App/Info.plist", internal_only: true },
    android: { package_name: "dev.feishu.codex.bridge", source_path: source, apk_path: join(root, "app-debug.apk"), snapshot_directory: join(root, "apk") },
  });
  const auth = new WebPairingAuth({ db, allowLocalRequests: false });
  const server = new DashboardServer({ db, auth, host: "127.0.0.1", port: 0, modes: [], mobileWebReleaseDirectory: releases, cleanupExpiredStagedAttachments: false });
  try {
    const base = await server.start();
    async function pairDevice(agent: string) {
      const pairing = auth.startPairing();
      const result = await fetch(base + "/api/auth/mobile/pair", { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": agent }, body: JSON.stringify({ code: pairing.code }) });
      expect(result.status).toBe(200);
      return (await result.json() as { token: string }).token;
    }
    const ios = await pairDevice("BridgeApp/0.5.0 (iOS)"), android = await pairDevice("BridgeApp/0.5.0 (Android)");
    const iosHeaders = { Authorization: "Bearer " + ios }, androidHeaders = { Authorization: "Bearer " + android };
    const session = await (await fetch(base + "/api/session", { headers: iosHeaders })).json() as { actionToken: string };
    const action = { ...iosHeaders, Origin: base, "X-Bridge-Action-Token": session.actionToken, "Content-Type": "application/json" };
    const endpoint = base + `/api/mobile/apps/${app.id}/web/build`;
    const settings = base + "/api/mobile/apps?view=web";
    expect((await fetch(settings)).status).toBe(401);
    const initial = await (await fetch(settings, { headers: iosHeaders })).json() as { apps: unknown[] };
    expect(initial.apps).toEqual([{ app: { id: app.id, name: app.name, enabled: true },
      web: { state: "idle", available: true, latest: null } }]);
    expect((await fetch(endpoint + "?view=web", { method: "POST", headers: iosHeaders })).status).toBe(403);
    expect((await fetch(endpoint, { method: "POST" })).status).toBe(401);
    expect((await fetch(endpoint, { method: "POST", headers: iosHeaders })).status).toBe(403);
    expect((await fetch(endpoint, { method: "POST", headers: action, body: JSON.stringify({ notes: "  " }) })).status).toBe(422);
    expect((await fetch(base + "/api/mobile/web-updates/latest")).status).toBe(401);
    const started = await fetch(endpoint, { method: "POST", headers: action, body: JSON.stringify({ notes: "双端页面更新" }) });
    expect(started.status).toBe(202);
    expect((await started.json() as { web: { state: string } }).web.state).toBe("running");
    expect((await fetch(endpoint, { method: "POST", headers: action, body: JSON.stringify({ notes: "重复构建" }) })).status).toBe(409);
    async function waitForFinish() {
      for (let attempt = 0; attempt < 300; attempt++) {
        const response = await fetch(base + `/api/mobile/apps/${app.id}`, { headers: iosHeaders });
        const view = await response.json() as { web: { state: string; message?: string; log?: string; latest: { build: number; revision: string } | null } };
        if (view.web.state !== "running") return view.web;
        await Bun.sleep(200);
      }
      throw new Error("Web build did not finish");
    }
    const finished = await waitForFinish();
    expect({ state: finished.state, log: finished.log }).toMatchObject({ state: "succeeded" });
    expect(finished.latest?.build).toBeGreaterThan(0);
    const iosRelease = await (await fetch(base + "/api/mobile/web-updates/latest", { headers: iosHeaders })).json() as { release: SignedWebManifest };
    const androidRelease = await (await fetch(base + "/api/mobile/web-updates/latest", { headers: androidHeaders })).json() as { release: SignedWebManifest };
    expect(iosRelease).toEqual(androidRelease);
    const url = base + "/api/mobile/web-updates/" + finished.latest!.revision;
    const iosBytes = Buffer.from(await (await fetch(url, { headers: iosHeaders })).arrayBuffer());
    const androidBytes = Buffer.from(await (await fetch(url, { headers: androidHeaders })).arrayBuffer());
    expect(androidBytes).toEqual(iosBytes);
    const key = createPublicKey({ key: await readFile(join(signing, "public.der")), format: "der", type: "spki" });
    const manifest = verifyWebRelease(iosRelease.release, iosBytes, key);
    expect(manifest).toMatchObject({ appId: "dev.feishu.codex.bridge", build: finished.latest!.build, notes: "双端页面更新", nativeApi: 1, minIosBuild: 1, minAndroidBuild: 1 });
    const bad = Buffer.from(iosBytes); bad[0] = bad[0]! ^ 1;
    expect(() => verifyWebRelease(iosRelease.release, bad, key)).toThrow();
    expect(manifest.files.some(file => file.path.startsWith("llada-live/"))).toBe(false);
    expect(manifest.files.some(file => file.path === "open-source-licenses/novnc-notice.txt")).toBe(true);
    await mkdir(join(releases, ".publish-lock"));
    await writeFile(join(releases, ".publish-lock", "owner.json"), JSON.stringify({ token: "interrupted", pid: 2_147_483_647 }));
    const accepted = await fetch(endpoint + "?view=web", { method: "POST", headers: action, body: JSON.stringify({ notes: "第二次页面更新" }) });
    expect(accepted.status).toBe(202);
    const job = await accepted.json() as { web: { startedAt: string } };
    expect(job).toMatchObject({ app: { id: app.id }, web: { state: "running", available: false, latest: finished.latest } });
    expect(job.web.startedAt).toBeTruthy();
    expect(job).not.toHaveProperty("android");
    expect(job.web).not.toHaveProperty("log");
    const second = await waitForFinish();
    const published = await (await fetch(settings, { headers: androidHeaders })).json();
    expect(published).toMatchObject({ apps: [{ app: { id: app.id },
      web: { startedAt: job.web.startedAt, state: "succeeded", latest: second.latest } }] });
    expect(second.state).toBe("succeeded");
    expect(second.latest!.build).toBeGreaterThan(finished.latest!.build);
    expect(second.latest!.revision).not.toBe(finished.latest!.revision);
    const previous = await readFile(join(releases, "current"), "utf8");
    const badBuilds = join(root, "not-a-directory");
    await writeFile(badBuilds, "file");
    process.env.BRIDGE_WEB_BUILD_DIR = badBuilds;
    expect((await fetch(endpoint, { method: "POST", headers: action, body: JSON.stringify({ notes: "失败的更新" }) })).status).toBe(202);
    const failure = await waitForFinish();
    expect(failure.state).toBe("failed");
    expect(await readFile(join(releases, "current"), "utf8")).toBe(previous);
    expect(Buffer.from(await (await fetch(url, { headers: androidHeaders })).arrayBuffer())).toEqual(androidBytes);
  } finally {
    await server.stop();
    db.close();
    if (originalSigning === undefined) delete process.env.BRIDGE_WEB_SIGNING_DIR; else process.env.BRIDGE_WEB_SIGNING_DIR = originalSigning;
    if (originalBuilds === undefined) delete process.env.BRIDGE_WEB_BUILD_DIR; else process.env.BRIDGE_WEB_BUILD_DIR = originalBuilds;
    const stateKey = createHash("sha256").update(resolve(releases)).digest("hex").slice(0, 24);
    await rm(join(tmpdir(), `bridge-managed-web-build-${stateKey}`), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
