import { spawnSync } from "node:child_process";
import { createPublicKey, randomUUID, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createSecureContext } from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { servicePaths } from "./ios-ota.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const otaDirectory = join(root, "ios/App/build/ios-ota");
const destination = join(root, "ios/App/build/dev-https");
const day = 86_400_000;
const lanName = /^en\d+$/;
const localDnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/i;
const usage = "用法：bun run dev:https:configure -- --ip <当前 IPv4> [--keep-ip <已签发 IPv4>] [--auto-lan]";

function command(args) {
  const result = spawnSync("/usr/bin/openssl", args, { encoding: "utf8", timeout: 10_000 });
  if (result.error || result.status !== 0) throw new Error(`openssl 失败：${result.error?.message || result.stderr?.trim()}`);
}

function macLocalHost() {
  const result = spawnSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 2_000 });
  const name = result.status === 0 ? result.stdout.trim().toLowerCase() + ".local" : "";
  return localDnsName.test(name) ? name : undefined;
}

function isLanIp(ip) {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return (a === 10 && (b !== 0 || c !== 0)) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function localV4(entry) {
  return entry.family === "IPv4" || entry.family === 4;
}

export function readDevHttpsSettings(directory = destination) {
  const settings = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8"));
  if (settings.schema !== 1 || !settings.cert || !settings.key || isIP(settings.ip) !== 4) throw new Error("开发 HTTPS 配置无效。");
  if (settings.lanInterface && (!lanName.test(settings.lanInterface) || !Array.isArray(settings.pinnedIps)
      || !settings.pinnedIps.length || !settings.pinnedIps.every(isLanIp) || !isLanIp(settings.ip))) {
    throw new Error("开发 HTTPS 的局域网网卡或固定 IP 无效。");
  }
  if (settings.localHost && !localDnsName.test(settings.localHost)) throw new Error("开发 HTTPS 本地主机名无效。");
  return settings;
}

export function devHttpsUrls(settings) {
  return [...new Set([settings.localHost, settings.ip, ...settings.pinnedIps ?? []].filter(Boolean))]
    .map(host => "https://" + host + ":5173/");
}

function signDevHttps({ ip, pinnedIps, lanInterface, localHost }, options) {
  const caRoot = options.caRoot ?? join(servicePaths(otaDirectory).tlsRoot, "tls");
  const directory = options.directory ?? destination;
  const ca = join(caRoot, "root-ca.pem"), caKey = join(caRoot, "root-ca.key");
  if (!existsSync(ca) || !existsSync(caKey)) throw new Error("找不到已生成的 OTA 根证书，请检查本机证书目录。");
  if ((statSync(caKey).mode & 0o077) !== 0) throw new Error("OTA 根证书私钥权限过宽。");
  const rootCert = new X509Certificate(readFileSync(ca));
  const rootKey = createPublicKey(readFileSync(caKey));
  if (!rootCert.ca || !rootCert.verify(rootCert.publicKey) || !rootKey.equals(rootCert.publicKey)
      || Date.parse(rootCert.validFrom) > Date.now() || Date.parse(rootCert.validTo) <= Date.now()) throw new Error("OTA 根证书无效或已过期。");

  const cert = join(directory, "server.pem"), key = join(directory, "server.key");
  const retained = pinnedIps.filter(address => address !== ip);
  if (retained.length) {
    // An offline address can only be retained from our own previously signed
    // development certificate. Never sign names supplied by network clients.
    const prior = new X509Certificate(readFileSync(cert));
    if (!prior.verify(rootCert.publicKey) || !retained.every(address => prior.checkIP(address))) {
      throw new Error("固定 IP 必须已在原开发证书中。");
    }
  }
  const ips = [...new Set([...pinnedIps, ip, "127.0.0.1"])];
  const dns = localHost ? ["localhost", localHost] : ["localhost"];
  const names = [...ips.map(address => "IP:" + address), ...dns.map(name => "DNS:" + name)].join(",");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(directory, ".certificate-"));
  const oldUmask = process.umask(0o077);
  try {
    const csr = join(staging, "server.csr"), next = join(staging, "server.pem"), config = join(staging, "extensions.cnf");
    // Reuse the private leaf key across DHCP changes. Only the validated
    // certificate needs an atomic replacement, including after a crash.
    const reuse = existsSync(key);
    if (reuse && (statSync(key).mode & 0o077) !== 0) throw new Error("开发证书私钥权限过宽。");
    const signingKey = reuse ? key : join(staging, "server.key");
    const keyArgs = reuse ? ["-key", signingKey] : ["-newkey", "rsa:2048", "-nodes", "-keyout", signingKey];
    writeFileSync(config, `[server]\nsubjectAltName=${names}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`, { mode: 0o600 });
    command(["req", "-new", ...keyArgs, "-sha256", "-subj", "/CN=Bridge Development HTTPS", "-out", csr]);
    command(["x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-set_serial", `0x${randomUUID().replaceAll("-", "")}`,
      "-days", "365", "-sha256", "-extfile", config, "-extensions", "server", "-out", next]);
    const pem = readFileSync(next), privateKey = readFileSync(signingKey);
    const leaf = new X509Certificate(pem);
    if (!ips.every(address => leaf.checkIP(address)) || !dns.every(name => leaf.checkHost(name, { wildcards: false }))
        || !leaf.verify(rootCert.publicKey) || !createPublicKey(privateKey).equals(leaf.publicKey)) throw new Error("开发服务证书校验失败。");
    createSecureContext({ cert: pem, key: privateKey, minVersion: "TLSv1.2" });
    const settings = { schema: 1, ip, cert, key, ca, pinnedIps, lanInterface, localHost };
    const temp = join(staging, "settings.json");
    writeFileSync(temp, JSON.stringify(settings, null, 2), { mode: 0o600 });
    if (!reuse) renameSync(signingKey, key);
    renameSync(next, cert);
    renameSync(temp, join(directory, "settings.json"));
    return settings;
  } finally { process.umask(oldUmask); rmSync(staging, { recursive: true, force: true }); }
}

export function configureDevHttps(ip, options = {}) {
  const interfaces = options.interfaces ?? networkInterfaces();
  const owner = Object.entries(interfaces).find(([name, rows]) =>
    (!options.autoLan || lanName.test(name)) && rows?.some(row => localV4(row) && row.address === ip && (!options.autoLan || !row.internal)));
  if (isIP(ip) !== 4 || !owner) throw new Error("--ip 必须是 Mac 当前网卡上的 IPv4 地址。");
  if (options.keepIp !== undefined && !isLanIp(options.keepIp)) throw new Error("--keep-ip 必须是已签发的局域网 IPv4 地址。");
  if (options.autoLan && !isLanIp(ip)) throw new Error("--auto-lan 只支持物理网卡上的私有 IPv4 地址。");
  const pinnedIps = [...new Set([ip, options.keepIp].filter(Boolean))];
  const lanInterface = options.autoLan ? owner[0] : undefined;
  const localHost = options.autoLan ? options.localHost ?? macLocalHost() : undefined;
  if (localHost !== undefined && !localDnsName.test(localHost)) throw new Error("开发 HTTPS 本地主机名无效。");
  return signDevHttps({ ip, pinnedIps, lanInterface, localHost }, options);
}

// Keep the two explicitly chosen names plus just the current DHCP address.
// No address while the network is down means keep serving the last certificate.
export function refreshDevHttps(options = {}) {
  const settings = readDevHttpsSettings(options.directory);
  if (!settings.lanInterface) return settings;
  const interfaces = options.interfaces ?? networkInterfaces();
  const addresses = (interfaces[settings.lanInterface] ?? [])
    .filter(row => localV4(row) && !row.internal && isLanIp(row.address)).map(row => row.address);
  const ip = addresses.includes(settings.ip) ? settings.ip : addresses[0];
  if (!ip) return settings;
  const leaf = new X509Certificate(readFileSync(settings.cert));
  if (settings.ip === ip && leaf.checkIP(ip) && Date.parse(leaf.validTo) > Date.now() + 7 * day) return settings;
  return signDevHttps({ ...settings, ip }, options);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2).filter(arg => arg !== "--");
    let ip, keepIp, autoLan = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--ip" && !ip && args[i + 1]) ip = args[++i];
      else if (args[i] === "--keep-ip" && !keepIp && args[i + 1]) keepIp = args[++i];
      else if (args[i] === "--auto-lan") autoLan = true;
      else throw new Error(usage);
    }
    if (!ip) throw new Error(usage);
    const settings = configureDevHttps(ip, { keepIp, autoLan });
    console.log("开发 HTTPS 证书已生成", devHttpsUrls(settings).join(" "));
    if (settings.lanInterface) console.log("开发前端将跟随网卡", settings.lanInterface);
    console.log("首次配置或切换模式后，请重启当前 checkout 的 Vite。");
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
