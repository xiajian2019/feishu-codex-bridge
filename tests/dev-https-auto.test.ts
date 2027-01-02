import { afterEach, expect, it } from "bun:test";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect } from "node:tls";
import { configureDevHttps, devHttpsUrls, readDevHttpsSettings, refreshDevHttps } from "../scripts/dev-https.mjs";
import { createDualProxy, watchDevHttps } from "../scripts/dev-vite-dual.mjs";
import { ensureVpnCertificate } from "../scripts/ios-ota.mjs";

const previous = "10.20.30.4", initial = "10.20.40.5", localHost = "voice-test.local";
const nic = (address: string) => ({ family: "IPv4", address, internal: false });
const wifi = (address: string) => ({ en0: [nic(address)] });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "bridge-dev-https-auto-"));
  dirs.push(dir);
  const ca = ensureVpnCertificate(dir, "127.0.0.1").ca;
  const options = { caRoot: dirname(ca), directory: join(dir, "dev") };
  const first = configureDevHttps(previous, { ...options, interfaces: wifi(previous) });
  const root = new X509Certificate(readFileSync(ca));
  const current = () => new X509Certificate(readFileSync(first.cert));
  const enable = () => configureDevHttps(initial, { ...options, interfaces: wifi(initial), autoLan: true, localHost, keepIp: previous });
  return { options, first, current, root, enable };
}

it("keeps legacy HTTPS manual until enabled and preserves the original CA and just two fixed LAN IPs through DHCP changes", () => {
  const { first, current, root, options, enable } = fixture();
  const original = current().fingerprint256;
  const { ip, cert, key, ca } = first;
  writeFileSync(join(options.directory, "settings.json"), JSON.stringify({ schema: 1, ip, cert, key, ca }));
  expect(refreshDevHttps({ ...options, interfaces: wifi(initial) }).ip).toBe(previous);
  expect(current().fingerprint256).toBe(original);
  const settings = enable();
  expect(settings.lanInterface).toBe("en0");
  expect(devHttpsUrls(settings)).toEqual(["https://voice-test.local:5173/", "https://" + initial + ":5173/", "https://" + previous + ":5173/"]);
  const both = current();
  expect(both.verify(root.publicKey)).toBe(true);
  expect(both.checkIP(previous)).toBe(previous);
  expect(both.checkIP(initial)).toBe(initial);
  expect(both.checkIP("127.0.0.1")).toBe("127.0.0.1");
  expect(both.checkHost("localhost")).toBe("localhost");
  expect(both.checkHost(localHost)).toBe(localHost);
  expect(statSync(key).mode & 0o077).toBe(0);
  const renewal = (address: string) => refreshDevHttps({ ...options, interfaces: wifi(address) });
  renewal(initial);
  expect(current().fingerprint256).toBe(both.fingerprint256);
  renewal("10.20.50.6");
  expect(current().checkIP("10.20.50.6")).toBeDefined();
  renewal("10.20.60.7");
  const last = current();
  expect(last.checkIP("10.20.50.6")).toBeUndefined();
  expect(last.checkIP("10.20.60.7")).toBeDefined();
  expect(last.checkIP(previous)).toBe(previous);
  expect(last.checkIP(initial)).toBe(initial);
  expect(last.checkHost(localHost)).toBe(localHost);
  expect(last.verify(root.publicKey)).toBe(true);
  expect(last.publicKey.equals(both.publicKey)).toBe(true);
  expect(readDevHttpsSettings(options.directory).ip).toBe("10.20.60.7");
});

it("does not sign unassigned or injected names, follow VPN addresses, or replace the certificate while disconnected", () => {
  const { current, options, enable } = fixture();
  const config = { ...options, interfaces: wifi(initial), autoLan: true, localHost };
  expect(() => configureDevHttps("10.20.10.8", config)).toThrow("--ip");
  expect(() => configureDevHttps(initial, { ...config, keepIp: "10.20.10.8" })).toThrow("原开发证书");
  expect(() => configureDevHttps(initial, { ...config, localHost: "*.local" })).toThrow();
  expect(() => configureDevHttps(initial, { ...config, interfaces: { utun4: [nic(initial)] } })).toThrow();
  enable();
  const fingerprint = current().fingerprint256;
  for (const inactive of [[], [nic("169.254.12.34")], [nic("203.0.113.40")], [nic("10.0.0.9")],
    [{ ...nic("192.168.1.11"), internal: true }], [{ family: "IPv6", address: "fe80::1" }]]) {
    const interfaces = { en0: inactive, utun4: [nic("10.0.0.18")], en5: [nic("192.168.1.10")] };
    expect(refreshDevHttps({ ...options, interfaces }).ip).toBe(initial);
    expect(current().fingerprint256).toBe(fingerprint);
  }
  refreshDevHttps({ ...options, interfaces: { en0: [{ ...nic("172.16.1.9"), family: 4 }] } });
  expect(current().checkIP("172.16.1.9")).toBeDefined();
  expect(current().checkIP("10.0.0.18")).toBeUndefined();
});

async function liveLeaf(port: number, ca: Buffer) {
  const socket = connect({ host: "127.0.0.1", port, ca, servername: localHost, rejectUnauthorized: true });
  try {
    await once(socket, "secureConnect");
    expect(socket.authorized).toBe(true);
    return new X509Certificate(socket.getPeerCertificate().raw);
  } finally { socket.destroy(); }
}

async function until(check: () => boolean) {
  const end = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error("Timed out waiting for the HTTPS watcher");
    await Bun.sleep(20);
  }
}

it("keeps the port and an upgraded connection live, retries a signing failure, and reloads only on a change", async () => {
  const { options, current, enable } = fixture();
  const settings = enable(), ca = readFileSync(settings.ca);
  const caKey = join(options.caRoot, "root-ca.key");
  const target = createServer((_req, res) => res.end("ok"));
  target.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    socket.on("data", chunk => socket.write(chunk));
    socket.on("error", () => socket.destroy());
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetPort = (target.address() as { port: number }).port;
  const proxy = await createDualProxy({ targetPort, cert: settings.cert, key: settings.key, port: 0, host: "127.0.0.1" });
  let address = initial, updates = 0, errors = 0;
  const stop = watchDevHttps(proxy, { ...options, intervalMs: 30, interfaces: () => wifi(address),
    log: () => updates++, warn: () => errors++ });
  const stream = request({ host: "127.0.0.1", port: proxy.port, agent: false, ca,
    headers: { Connection: "Upgrade", Upgrade: "websocket" } });
  try {
    const first = await liveLeaf(proxy.port, ca);
    const upgrade = once(stream, "upgrade");
    stream.end();
    const [, socket] = await upgrade;
    async function echo(value: string) {
      const data = once(socket, "data");
      socket.write(value);
      expect((await data)[0].toString()).toBe(value);
    }
    await echo("before");
    chmodSync(caKey, 0o644);
    address = "10.20.70.8";
    await until(() => errors > 0);
    expect(current().fingerprint256).toBe(first.fingerprint256);
    expect((await liveLeaf(proxy.port, ca)).fingerprint256).toBe(first.fingerprint256);
    await Bun.sleep(80);
    expect(errors).toBe(1);
    chmodSync(caKey, 0o600);
    await until(() => updates === 1);
    const next = await liveLeaf(proxy.port, ca);
    expect(next.checkIP(address)).toBe(address);
    expect(next.checkIP(initial)).toBe(initial);
    expect(next.checkIP(previous)).toBe(previous);
    expect(next.fingerprint256).not.toBe(first.fingerprint256);
    await echo("after");
    expect((await fetch("http://127.0.0.1:" + proxy.port + "/")).status).toBe(200);
    await Bun.sleep(120);
    expect(updates).toBe(1);
    socket.destroy();
  } finally { stop(); stream.destroy(); proxy.close(); target.close(); }
}, 10000);
