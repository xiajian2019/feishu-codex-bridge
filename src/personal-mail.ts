import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ImapFlow, type MessageStructureObject } from "imapflow";
import { z } from "zod";
import type { Envelope, MailPage, MailRequest } from "./personal-connector.js";

type GoogleClient = { client_id: string; client_secret: string };
type Google = GoogleClient & { provider: "gmail"; address: string; refresh_token: string };
type Tencent = { provider: "qq" | "exmail"; address: string; password: string; folders: string[] };
type Credential = Google | Tencent;
const scope = "https://www.googleapis.com/auth/gmail.readonly";
const service = "dev.feishu.codex.bridge.personal-mail";
const random = () => randomBytes(24).toString("base64url");
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");
const limit = 24_000;
const week = 7 * 86_400_000;

function vault() {
  const { secrets } = (globalThis as unknown as { Bun: { secrets: {
    get(service: string, name: string): Promise<string | null>;
    set(service: string, name: string, value: string): Promise<void>;
    delete(service: string, name: string): Promise<boolean>;
  } } }).Bun;
  return secrets;
}

async function exchange(fields: Record<string, string>) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", body: new URLSearchParams(fields), redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Google 授权已失效");
  const tokens = await response.json() as { scope?: string; access_token?: string; refresh_token?: string };
  if (!tokens.access_token || (tokens.scope && tokens.scope !== scope)) throw new Error("需要单独的 Gmail 只读授权");
  return tokens;
}

async function googleLogin(filename: string): Promise<Google> {
  const { client_id, client_secret } = z.object({
    client_id: z.string().endsWith(".apps.googleusercontent.com"), client_secret: z.string().min(1),
  }).parse(JSON.parse(await readFile(filename, "utf8")).installed);
  const state = random();
  const verifier = randomBytes(48).toString("base64url");
  const server = createServer();
  try {
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无法启动本机回调");
    const redirect_uri = "http://127.0.0.1:" + address.port + "/";
    const code = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("授权超时")), 300_000);
      server.on("request", (req, res) => {
        const url = new URL(req.url || "/", redirect_uri);
        if (req.method !== "GET" || req.headers.host !== new URL(redirect_uri).host || url.pathname !== "/" ||
          url.searchParams.get("state") !== state) {
          res.writeHead(400).end(); return;
        }
        clearTimeout(timer);
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
          .end("请返回 Mac 终端查看连接结果。");
        const code = url.searchParams.get("code");
        if (code) ok(code); else fail(new Error("未获授权"));
      });
      console.log("在本机浏览器打开以下地址，仅授权读取 Gmail\n" +
        "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
          client_id, redirect_uri, response_type: "code", scope, access_type: "offline", prompt: "consent",
          state, code_challenge: digest(verifier), code_challenge_method: "S256",
        }));
    });
    const token = await exchange({ client_id, client_secret, code, redirect_uri, code_verifier: verifier, grant_type: "authorization_code" });
    if (!token.refresh_token) throw new Error("缺少刷新令牌");
    const profile = await gmailGet<{ emailAddress: string }>(token.access_token!, "profile");
    return { provider: "gmail", client_id, client_secret, address: profile.emailAddress, refresh_token: token.refresh_token };
  } finally { server.close(); }
}

async function gmailGet<T>(token: string, path: string): Promise<T> {
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json() as Promise<T>;
}

type Part = {
  mimeType?: string; filename?: string; headers?: { name: string; value: string }[];
  body?: { data?: string }; parts?: Part[];
};
type GmailMessage = { id: string; threadId: string; internalDate: string; labelIds?: string[]; payload: Part };
function plain(text: string, html: boolean) {
  return (html ? text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&") : text)
    .replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, limit);
}

export function gmailText(p: Part): string {
  if (p.filename || p.headers?.some(h => h.name.toLowerCase() === "content-disposition" && /attachment/i.test(h.value))) return "";
  if (p.mimeType?.startsWith("multipart/")) {
    const children = p.parts ?? [];
    return children.find(x => !x.filename && x.mimeType === "text/plain" && x.body?.data)
      ? children.filter(x => x.mimeType === "text/plain").map(gmailText).join("\n").trim().slice(0, limit)
      : children.map(gmailText).filter(Boolean).join("\n").slice(0, limit);
  }
  return p.body?.data && (p.mimeType === "text/plain" || p.mimeType === "text/html")
    ? plain(Buffer.from(p.body.data, "base64url").toString(), p.mimeType === "text/html") : "";
}

const excluded = (m: GmailMessage) => m.labelIds?.some(id => ["SPAM", "TRASH", "DRAFT", "SENT"].includes(id));
const messagePath = (id: string) => "messages/" + encodeURIComponent(id);

export async function gmailSync(token: string, cursor: string, known: string[] = []): Promise<MailPage> {
  // Capture the watermark before listing so delivery during the first sync is replayed.
  const progress = cursor ? JSON.parse(cursor) as { history?: string; page?: string; initial?: string; since?: number; verify?: string[] } : {};
  const ids = new Set<string>();
  let next: typeof progress;
  const query = new URLSearchParams({ maxResults: "40" });
  if (progress.page) query.set("pageToken", progress.page);
  if (progress.verify?.length) {
    for (const id of progress.verify.slice(0, 40)) ids.add(id);
    next = { ...progress, verify: progress.verify.slice(40) };
  } else if (progress.history) {
    query.set("startHistoryId", progress.history);
    try {
      type History = { historyId: string; nextPageToken?: string; history?: { messages?: { id: string }[] }[] };
      const h = await gmailGet<History>(token, "history?" + query);
      for (const row of h.history ?? []) for (const m of row.messages ?? []) ids.add(m.id);
      next = h.nextPageToken ? { history: progress.history, page: h.nextPageToken } : { history: h.historyId };
    } catch (e) {
      if (!(e instanceof Error) || e.message !== "404") throw e;
      // A history gap requires a fresh listing and revalidation of previously tracked IDs.
      return { ...await gmailSync(token, JSON.stringify({ verify: known })), reset: true };
    }
  } else {
    const initial = progress.initial ?? (await gmailGet<{ historyId: string }>(token, "profile")).historyId;
    const since = progress.since ?? Math.floor((Date.now() - week) / 1000);
    query.set("q", "after:" + since + " -in:sent -in:drafts");
    const page = await gmailGet<{ messages?: { id: string }[]; nextPageToken?: string }>(token, "messages?" + query);
    for (const m of page.messages ?? []) ids.add(m.id);
    next = page.nextPageToken ? { initial, since, page: page.nextPageToken } : { history: initial };
  }
  const add: Envelope[] = [], remove: string[] = [];
  const pending = [...ids];
  while (pending.length) {
    await Promise.all(pending.splice(0, 4).map(async id => {
      try {
        const m = await gmailGet<GmailMessage>(token, messagePath(id) + "?format=metadata&metadataHeaders=Subject&metadataHeaders=From");
        if (excluded(m)) { remove.push(id); return; }
        const header = (name: string) => m.payload.headers?.find(h => h.name.toLowerCase() === name)?.value.slice(0, 500) ?? "";
        add.push({ id, thread: m.threadId, sender: header("from"), subject: header("subject"), at: Number(m.internalDate) });
      } catch (e) {
        if (!(e instanceof Error) || e.message !== "404") throw e;
        remove.push(id);
      }
    }));
  }
  return { add, remove, cursor: JSON.stringify(next), more: !!next.page || !!next.verify?.length || (!next.history && !next.initial) };
}

function textParts(root?: MessageStructureObject): MessageStructureObject[] {
  if (!root || root.disposition === "attachment" || root.dispositionParameters?.filename || root.parameters?.name) return [];
  if (root.type.startsWith("multipart/")) return root.childNodes?.flatMap(textParts) ?? [];
  return ["text/plain", "text/html"].includes(root.type) ? [root] : [];
}

function imapClient(credential: Tencent) {
  return new ImapFlow({
    host: credential.provider === "qq" ? "imap.qq.com" : "imap.exmail.qq.com", secure: true, port: 993,
    auth: { user: credential.address, pass: credential.password }, logger: false, disableAutoIdle: true,
    clientInfo: { name: "Bridge", version: "1.0" }, socketTimeout: 20_000, connectionTimeout: 15_000,
  });
}

type Reader = Pick<ImapFlow, "connect" | "close" | "on" | "mailboxOpen" | "fetchOne" | "download" | "search" | "fetchAll">;
export async function tencent(credential: Tencent, cursor: string, known: string[], readIds?: string[],
  client: Reader = imapClient(credential), checkOnly = false) {
  client.on("error", () => client.close());
  const page: MailPage = { add: [], remove: [], cursor: "" };
  const result: Record<string, string> = {};
  const checkpoints: { validity: string; uid: number }[] = JSON.parse(cursor || "[]");
  try {
    await client.connect();
    for (const [i, folder] of credential.folders.entries()) {
      if (readIds && !readIds.some(id => id.startsWith(i + "/"))) continue;
      const box = await client.mailboxOpen(folder, { readOnly: true });
      const validity = String(box.uidValidity);
      if (!box.readOnly || !box.uidValidity) throw new Error("邮箱未进入只读状态");
      if (checkOnly) continue;
      const prefix = i + "/" + validity + "/";
      if (readIds) {
        for (const id of readIds.filter(id => id.startsWith(prefix))) {
          const uid = id.slice(prefix.length);
          if (!/^\d+$/.test(uid)) throw new Error("邮件标识失效");
          const meta = await client.fetchOne(uid, { bodyStructure: true }, { uid: true });
          if (!meta) continue;
          const parts = textParts(meta.bodyStructure);
          const part = parts.find(p => p.type === "text/plain") ?? parts[0];
          if (!part) continue;
          const { content } = await client.download(uid, part.part || "1", { uid: true, maxBytes: 100_000 });
          if (!content) continue;
          const buffers = [];
          for await (const b of content) buffers.push(Buffer.from(b));
          result[id] = plain(Buffer.concat(buffers).toString(), part.type === "text/html");
        }
        continue;
      }
      const previous = checkpoints[i];
      const fresh = previous?.validity !== validity;
      const last = fresh ? 0 : previous.uid;
      const uids = await client.search({ since: new Date(Date.now() - week), deleted: false }, { uid: true });
      if (!uids) throw new Error("无法枚举邮件");
      const visible = new Set(uids);
      // Absence from the seven-day window alone does not mean an older tracked message was deleted.
      const missing: string[] = [];
      for (const key of known) {
        if (!key.startsWith(i + "/")) continue;
        if (!key.startsWith(prefix)) page.remove.push(key);
        else if (!visible.has(Number(key.slice(prefix.length)))) missing.push(key.slice(prefix.length));
      }
      for (let offset = 0; offset < missing.length; offset += 200) {
        const batch = missing.slice(offset, offset + 200);
        const existing = await client.search({ uid: batch.join(","), deleted: false }, { uid: true });
        if (!existing) throw new Error("无法核对历史邮件");
        for (const uid of batch) if (!existing.includes(Number(uid))) page.remove.push(prefix + uid);
      }
      const candidates = new Set(known);
      const incoming = uids.filter(n => n > last || !candidates.has(prefix + n)).sort((a, b) => a - b);
      const batch = incoming.slice(0, 100);
      if (batch.length < incoming.length) page.more = true;
      if (batch.length) {
        const messages = await client.fetchAll(batch, {
          envelope: true, internalDate: true, headers: ["references"],
        }, { uid: true });
        for (const m of messages) {
          const ref = m.headers?.toString().match(/<[^<>\s]+>/)?.[0];
          const root = ref || m.envelope?.inReplyTo || m.envelope?.messageId || prefix + m.uid;
          page.add.push({
            id: prefix + m.uid, thread: digest(root), at: new Date(m.internalDate ?? Date.now()).getTime(),
            sender: (m.envelope?.from?.[0]?.address || "").slice(0, 500), subject: (m.envelope?.subject || "").slice(0, 500),
          });
        }
      }
      checkpoints[i] = { validity, uid: Math.max(last, batch.at(-1) ?? 0) };
    }
    page.cursor = JSON.stringify(checkpoints);
    return readIds ? result : page;
  } finally { client.close(); }
}

async function setup() {
  if (!process.stdin.isTTY) throw new Error("需要本机终端");
  let muted = false;
  const output = new Writable({ write(chunk, _, done) { if (!muted) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  let credential: Credential;
  try {
    const type = (await rl.question("邮箱类型（1 Gmail / 2 QQ 邮箱 / 3 腾讯企业邮） ")).trim();
    if (type === "1") {
      const file = (await rl.question("Google 桌面应用 OAuth 客户端 JSON 路径 ")).trim();
      credential = await googleLogin(file);
    } else {
      if (type !== "2" && type !== "3") throw new Error("类型无效");
      const address = z.string().email().parse((await rl.question("邮箱地址 ")).trim());
      const folder = (await rl.question("除了收件箱，还要同步的归档文件夹名（可留空） ")).trim();
      if (/[\r\n\0]/.test(folder)) throw new Error("无效目录");
      process.stdout.write("客户端授权码（输入不回显） ");
      muted = true;
      const password = (await rl.question("")).trim();
      process.stdout.write("\n");
      if (!password) throw new Error("授权码为空");
      credential = { provider: type === "2" ? "qq" : "exmail", address, password,
        folders: folder && folder.toUpperCase() !== "INBOX" ? ["INBOX", folder] : ["INBOX"] };
      await tencent(credential, "", [], undefined, imapClient(credential), true);
    }
  } finally { rl.close(); }
  const code = random();
  const key = "setup-" + digest(code);
  await vault().set(service, key, JSON.stringify({ credential, expires: Date.now() + 300_000 }));
  console.log("请在工作台的「连接邮箱」中输入一次性连接码，5 分钟内有效。请勿分享。", code);
  try {
    for (let n = 0; n < 150; n++) {
      await new Promise(r => setTimeout(r, 2000));
      if (!await vault().get(service, key)) { console.log("连接码已使用。"); return; }
    }
  } finally { await vault().delete(service, key); }
}

async function handle(input: MailRequest) {
  if (input.kind === "claim") {
    const key = "setup-" + digest(input.code);
    const pending = JSON.parse(await vault().get(service, key) || "null");
    if (!pending || pending.expires <= Date.now() || !await vault().delete(service, key)) throw new Error("连接码已失效");
    const credential: Credential = pending.credential;
    const reference = randomUUID();
    await vault().set(service, reference, JSON.stringify(credential));
    return { provider: credential.provider, address: credential.address, reference,
      folders: credential.provider === "gmail" ? ["接收的邮件（含归档）"] : credential.folders };
  }
  if (!/^[0-9a-f-]{36}$/.test(input.reference)) throw new Error("凭据引用无效");
  if (input.kind === "forget") {
    await vault().delete(service, input.reference); return true;
  }
  const credential: Credential = JSON.parse(await vault().get(service, input.reference) || "null");
  if (credential.provider !== "gmail") {
    return input.kind === "sync" ? tencent(credential, input.cursor, input.known) : tencent(credential, "", [], input.ids);
  }
  const { client_id, client_secret, refresh_token } = credential;
  const token = (await exchange({ client_id, client_secret, refresh_token, grant_type: "refresh_token" })).access_token!;
  if (input.kind === "sync") return gmailSync(token, input.cursor, input.known);
  const texts: Record<string, string> = {};
  for (const id of input.ids) {
    const m = await gmailGet<GmailMessage>(token, messagePath(id) + "?format=full");
    if (!excluded(m)) texts[id] = gmailText(m.payload);
  }
  return texts;
}

export async function mailWorker() {
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    process.stdout.write(JSON.stringify(await handle(JSON.parse(raw))));
  } catch { process.exitCode = 1; }
}

if (pathToFileURL(resolve(process.argv[1] || "")).href === import.meta.url) {
  if (process.argv[2] === "--worker") await mailWorker();
  if (process.argv[2] === "--setup") await setup().catch(() => {
    console.error("未完成邮箱连接。请检查类型、OAuth 文件、IMAP 授权和本机钥匙串。");
    process.exitCode = 1;
  });
}
