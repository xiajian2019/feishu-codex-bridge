import { createHash, randomUUID } from "node:crypto";
import { chmodSync, realpathSync } from "node:fs";
import { z } from "zod";
import { DatabaseSync, type SqliteDatabase } from "./sqlite.js";
import type { AgentAccount, AgentJob, PersonalAgent } from "./personal-codex.js";
import type { MailConnection, MailConnector, MailPage } from "./personal-connector.js";
import type { PersonalItem, PersonalAccount, PersonalView, PersonalRule, RuleDraft, PersonalPreview } from "./personal-types.js";

const minute = 60_000;
const day = minute * 1440;
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("base64url");
const text = (max: number) => z.string().trim().max(max);
const id = text(200).min(1);
const rule = z.object({
  sender: z.union([z.literal(""), text(200).email()]), subject: text(160), except: text(160),
  label: text(50).min(1), archive: z.boolean(),
}).strict().refine(r => !!r.sender || r.subject.length >= 2);
const scope = { account: id };
const action = z.discriminatedUnion("op", [
  z.object({ op: z.literal("connect"), code: z.string().regex(/^[\w-]{32}$/) }),
  z.object({ op: z.literal("create"), title: text(240).min(1) }),
  z.object({ op: z.literal("disconnect"), ...scope, confirm: z.literal(true) }),
  z.object({ op: z.literal("access"), ...scope, device: id, grant: z.boolean() }),
  z.object({ op: z.literal("pause"), ...scope, paused: z.boolean() }),
  z.object({ op: z.literal("sync"), ...scope }),
  z.object({ op: z.literal("memory"), ...scope, memory: text(1500) }),
  z.object({ op: z.literal("agent"), ...scope, home: text(200), reserve: z.number().int().min(0).max(100),
    daily: z.number().int().min(1).max(100), auto: z.boolean(), consent: z.boolean() }),
  z.object({ op: z.literal("read"), ...scope, item: id, message: id }),
  z.object({ op: z.literal("update"), ...scope, item: id, revision: id, note: text(1500),
    state: z.enum(["open", "waiting", "later", "done", "info"]), remind: z.number().int().positive().max(8640000000000000).nullable() }),
  z.object({ op: z.literal("preview"), ...scope, rule }),
  z.object({ op: z.literal("install"), ...scope, rule, fingerprint: id }),
  z.object({ op: z.literal("toggle"), ...scope, ruleId: id, enabled: z.boolean() }),
  z.object({ op: z.literal("remove"), ...scope, ruleId: id }),
  z.object({ op: z.literal("analyze"), ...scope, mode: z.enum(["ask", "brief", "classify", "rule"]),
    items: z.array(id).max(20), question: text(2500) }),
]);
export class DeskError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
export interface DeskContext {
  device: string;
  authorized(): boolean;
  devices: PersonalView["devices"];
}
interface Entry extends PersonalItem { thread: string; manual?: boolean; replied?: number }
interface Account {
  key: string;
  owner: string;
  connection: MailConnection | null;
  config: PersonalAccount;
  items: Entry[];
  cursor: string;
  next: number;
  identity: string;
  lastBrief: number;
  retryAfter: number;
}
type Row = { id: string; data: string; revision: number };
type Snapshot = { account: Account; revision: number };
const display = (e: Entry): PersonalItem => {
  const { thread: _thread, manual: _manual, replied: _replied, ...item } = e;
  return item;
};
function log(a: Account, message: string, tokens?: number) {
  a.config.logs.unshift({ at: Date.now(), text: message, tokens });
  a.config.logs.length = Math.min(a.config.logs.length, 50);
}
function accountFor(device: string, connection: MailConnection | null): Account {
  const key = randomUUID();
  return {
    key, owner: device, connection, items: [], cursor: "", next: 0, identity: "", lastBrief: 0, retryAfter: 0,
    config: {
      id: key, address: connection?.address ?? "我的跟进", provider: connection?.provider ?? "local",
      folders: connection?.folders ?? [], owner: true, grants: [], paused: false, lastSync: 0,
      error: "", memory: "", brief: "", citations: [], rules: [], logs: [],
      model: "", home: "", remaining: null, auto: false, daily: 8, reserve: 25,
    },
  };
}
function newItem(a: Account, thread: string, title: string): Entry {
  return { id: randomUUID(), thread, account: a.key, title, sender: "", updated: Date.now(),
    state: "open", category: a.connection ? "待核对" : "个人", summary: "", due: "", note: "", label: "",
    remind: null, messages: [], revision: randomUUID(), pending: true };
}

function matches(rule: RuleDraft, message: { subject: string; sender: string }) {
  const sender = message.sender.match(/<([^<>]+)>$/)?.[1] ?? message.sender;
  return (!rule.sender || sender.trim().toLowerCase() === rule.sender.toLowerCase()) &&
    message.subject.toLowerCase().includes(rule.subject.toLowerCase()) &&
    (!rule.except || !message.subject.toLowerCase().includes(rule.except.toLowerCase()));
}

export function preview(items: PersonalItem[], rules: PersonalRule[], draft: RuleDraft): PersonalPreview {
  const matchesList: string[] = [], conflicts: string[] = [];
  for (const item of items) for (const m of item.messages.slice(0, 1)) {
    if (!matches(draft, m)) continue;
    (rules.some(r => r.enabled && matches(r, m)) ? conflicts : matchesList).push(m.id);
  }
  return { matches: matchesList, conflicts, fingerprint: hash([draft, rules, matchesList, conflicts]) };
}

// A rule in Bridge can only add a local label. Native filters are installed in the mailbox by the user.
function classifyLocally(a: Account, item: Entry) {
  const latest = item.messages[0];
  const rules = latest ? a.config.rules.filter(r => r.enabled && matches(r, latest)) : [];
  item.label = rules.length === 1 ? rules[0].label : rules.length > 1 ? "规则冲突" : "";
}
function ingest(a: Account, page: MailPage, now: number) {
  const deleted = new Set(page.remove);
  const groups = new Map(a.items.map(i => [i.thread, i]));
  const seen = new Set<string>();
  for (const item of a.items) {
    const original = item.messages;
    item.messages = original.filter(m => !deleted.has(m.id));
    if (item.messages.length !== original.length) {
      item.summary = ""; item.due = ""; item.pending = !!item.messages.length;
      item.revision = randomUUID();
    }
    for (const m of item.messages) seen.add(m.id);
    if (item.messages.some(m => m.at > now - 30 * day) || item.manual) continue;
    groups.delete(item.thread);
  }
  let changes = 0;
  for (const m of page.add.sort((x, y) => x.at - y.at)) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const item = groups.get(m.thread) ?? newItem(a, m.thread, m.subject);
    const isReply = !item.messages.length || m.at >= item.messages[0].at;
    item.messages.push({ id: m.id, subject: m.subject, sender: m.sender, at: m.at });
    item.messages.sort((x, y) => y.at - x.at);
    if (isReply) {
      if (item.manual && item.messages.length > 1) item.replied = now;
      if (item.state !== "open") { item.state = "open"; item.remind = null; }
      item.summary = ""; item.due = ""; item.category = "待核对"; item.pending = true;
    }
    groups.set(m.thread, item);
    item.revision = randomUUID();
    changes++;
  }
  a.items = [...groups.values()];
  for (const i of a.items) {
    const m = i.messages[0];
    if (m) { i.title = m.subject || "（无主题）"; i.sender = m.sender; i.updated = m.at; }
    classifyLocally(a, i);
  }
  if (changes || deleted.size || page.reset) {
    if (deleted.size || page.reset) { a.config.brief = ""; a.config.citations = []; }
    log(a, "同步新增 " + changes + " 封" + (page.reset ? "，已重建增量位置" : ""));
  }
  a.cursor = page.cursor;
  a.config.lastSync = now;
  a.config.error = "";
  a.next = now + (page.more ? 10_000 : 15 * minute);
}
export function personalPath(path: string) { return realpathSync(path) + ".personal.sqlite"; }

export class PersonalService {
  private db: SqliteDatabase;
  private timer?: ReturnType<typeof setInterval>;
  private readonly work = new Set<Promise<unknown>>();
  private readonly abort = new AbortController();
  private ticking = false;
  constructor(path: string, private readonly mail: MailConnector, private readonly agent: PersonalAgent) {
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS daily(day TEXT PRIMARY KEY, used INTEGER NOT NULL);`);
  }
  get isIdleForDevelopmentRotation(): boolean { return !this.ticking && this.work.size === 0; }
  pauseForDevelopmentRotation(): boolean {
    if (!this.isIdleForDevelopmentRotation) return false;
    clearInterval(this.timer);
    this.timer = undefined;
    return true;
  }
  start() {
    if (!this.timer) this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 15_000);
    this.timer.unref?.();
  }
  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await Promise.allSettled([...this.work]);
    this.db.close();
  }
  private track<T>(job: Promise<T>) {
    this.work.add(job);
    const finish = () => this.work.delete(job);
    void job.then(finish, finish);
    return job;
  }
  private snapshots(): Snapshot[] {
    return (this.db.prepare("SELECT * FROM sources").all() as unknown as Row[])
      .map(r => ({ account: JSON.parse(r.data), revision: r.revision }));
  }
  private save(s: Snapshot) {
    const serialized = JSON.stringify(s.account);
    if (!s.revision) this.db.prepare("INSERT INTO sources VALUES(?,1,?)").run(s.account.key, serialized);
    else if (!this.db.prepare("UPDATE sources SET data=?, revision=revision+1 WHERE id=? AND revision=?")
      .run(serialized, s.account.key, s.revision).changes) throw new DeskError("数据已更新，请刷新后重试。", 409);
    s.revision++;
  }
  private get(key: string, ctx?: DeskContext, owner = false): Snapshot {
    if (ctx && !ctx.authorized()) throw new DeskError("设备授权已过期。", 401);
    const row = this.db.prepare("SELECT * FROM sources WHERE id=?").get(key) as unknown as Row | undefined;
    const a: Account | undefined = row && JSON.parse(row.data);
    if (!row || !a || (ctx && ctx.device !== a.owner && (owner || !a.config.grants.includes(ctx.device)))) {
      throw new DeskError("该设备未获此账号授权。", 403);
    }
    return { account: a, revision: row.revision };
  }
  reminders(ctx: DeskContext) {
    if (!ctx.authorized()) throw new DeskError("设备授权已失效。", 401);
    const now = Date.now();
    return this.snapshots().flatMap(({account: a}) => {
      if (a.config.paused || (ctx.device !== a.owner && !a.config.grants.includes(ctx.device))) return [];
      return a.items.flatMap(i => {
        const at = i.replied || i.remind;
        if (!at || at > now || i.state === "done") return [];
        return [{ id: hash([a.key, i.id, at]), at }];
      });
    });
  }
  view(ctx: DeskContext, tasks: PersonalView["tasks"]): PersonalView {
    const view: PersonalView = { accounts: [], items: [], tasks, devices: [], homes: [] };
    for (const { account: a } of this.snapshots()) {
      const owner = a.owner === ctx.device;
      if (!owner && !a.config.grants.includes(ctx.device)) continue;
      view.accounts.push(owner ? a.config : { ...a.config, owner, grants: [], rules: [], memory: "", logs: [], home: "" });
      for (const item of a.items) {
        const copy = display(item);
        if (copy.remind && copy.remind <= Date.now() && copy.state !== "done") copy.state = "open";
        view.items.push(copy);
      }
    }
    if (view.accounts.some(a => a.owner)) {
      view.homes = this.agent.homes();
      view.devices = ctx.devices;
    }
    return view;
  }
  private async lease<T>(key: string, task: () => Promise<T>): Promise<T> {
    const owner = randomUUID();
    const now = Date.now();
    const claim = this.db.prepare(`INSERT INTO jobs VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET
      owner=excluded.owner,expires=excluded.expires WHERE jobs.expires<=?`).run(key, owner, now + 300_000, now);
    if (!claim.changes) throw new DeskError("任务正在处理中，请稍后重试。", 409);
    try { return await task(); }
    finally { this.db.prepare("DELETE FROM jobs WHERE key=? AND owner=?").run(key, owner); }
  }
  private async sync(s: Snapshot, ctx?: DeskContext) {
    const a = s.account;
    if (!ctx && a.next > Date.now()) return {};
    if (!a.connection || a.config.paused) throw new DeskError("此来源尚未连接或已暂停。");
    return this.lease("sync-" + a.key, async () => {
      try {
        const known = a.items.flatMap(i => i.messages.map(m => m.id));
        const page = await this.mail.sync(a.connection!.reference, a.cursor, known);
        if (ctx) this.get(a.key, ctx, true);
        ingest(a, page, Date.now());
      } catch (e) {
        if (e instanceof DeskError) throw e;
        a.next = Date.now() + 15 * minute;
        a.config.error = "邮箱同步失败，请检查网络、授权或钥匙串。";
        log(a, a.config.error);
      }
      this.save(s);
      return {};
    });
  }
  tick() {
    if (this.abort.signal.aborted || this.ticking) return Promise.resolve();
    this.ticking = true;
    return this.track(this.background().finally(() => { this.ticking = false; }));
  }
  private async background() {
    for (const { account } of this.snapshots()) {
      if (this.abort.signal.aborted) break;
      try {
        if (account.connection && !account.config.paused && account.next <= Date.now()) await this.sync(this.get(account.key));
        const s = this.get(account.key);
        const a = s.account, now = new Date();
        if (!a.config.auto || a.config.paused || a.config.error || a.retryAfter > now.getTime()) continue;
        const pending = a.items.filter(i => i.pending && i.messages.length);
        const recent = a.items.filter(i => i.updated > a.lastBrief && i.state !== "done").sort((x,y) => y.updated - x.updated);
        if (pending.length) await this.analyze(s, "classify", pending.slice(0, 8), "");
        else if (recent.length && now.getDay() % 6 && now.getHours() >= 9 &&
          new Date(a.lastBrief).toDateString() !== now.toDateString()) await this.analyze(s, "brief", recent.slice(0, 20), "");
      } catch (e) {
        if (e instanceof DeskError && e.status === 409) continue;
        // No provider error details in logs. Other accounts must keep syncing.
      }
    }
  }

  private async analyze(s: Snapshot, mode: AgentJob["mode"], items: Entry[], question: string, ctx?: DeskContext) {
    const a = s.account, c = a.config;
    if (!c.home || c.paused || this.abort.signal.aborted) throw new DeskError("请先在设置中授权 Codex 并启用该来源。");
    if (mode !== "rule" && !items.length) throw new DeskError("请先选择有内容的事项。");
    const check = () => {
      if (this.abort.signal.aborted || this.get(a.key, ctx, true).revision !== s.revision) {
        throw new DeskError("数据或授权有变化，本次结果已放弃。", 409);
      }
    };
    return this.lease("agent", async () => {
      try {
        const account = await this.agent.inspect(c.home);
        check();
        if (account.identity !== a.identity) throw new DeskError("Codex 登录身份已改变，请重新授权。");
        if (account.model !== c.model) throw new DeskError("可用模型已改变，请重新保存 Codex 设置并验证。");
        c.remaining = account.remaining;
        if (account.remaining == null || !Number.isFinite(account.remaining) || account.remaining <= c.reserve) throw new DeskError("剩余额度不足或暂不可用，已暂停分析。");
        if (!ctx) {
          const date = new Date().toDateString();
          if (!this.db.prepare(`INSERT INTO daily VALUES(?,1) ON CONFLICT(day) DO UPDATE SET used=used+1 WHERE used<?`)
            .run(date, c.daily).changes) throw new DeskError("已达到后台用量上限。");
        }
        const toRead = mode === "classify" || mode === "ask" ? items.slice(0, 8).flatMap(i => i.messages.slice(0, 2).map(m => m.id)) : [];
        const bodies = a.connection && toRead.length ? await this.mail.read(a.connection.reference, toRead) : {};
        check();
        const sources = items.map(i => ({
          id: i.id, sender: i.sender, subject: i.title, time: new Date(i.updated).toISOString(),
          text: [i.note, i.summary, ...i.messages.slice(0, 2).map(m => bodies[m.id]?.split(/\n(?:>|On .+ wrote:|发件人[：:])/i)[0].slice(0, 1800))]
            .filter(Boolean).join("\n"),
        }));
        const output = await this.agent.run(account, { mode, sources, question, memory: c.memory }, this.abort.signal);
        check();
        if (mode === "classify") for (const result of output.items) {
          const item = items.find(i => i.id === result.id)!;
          item.category = result.category; item.summary = result.summary; item.due = result.due;
          if (!item.manual) item.state = result.category === "等对方" ? "waiting" :
            ["通知", "订阅"].includes(result.category) ? "info" : "open";
          item.revision = randomUUID(); item.pending = false;
        }
        if (mode === "brief") {
          c.brief = output.answer; c.citations = output.citations; a.lastBrief = Date.now();
        }
        a.retryAfter = 0; c.model = account.model;
        log(a, ({ ask: "问题已回答", brief: "摘要已更新", classify: "整理 " + items.length + " 项", rule: "已起草规则" })[mode], output.tokens);
        this.save(s);
        return { answer: output.answer, citations: output.citations, draft: mode === "rule" ?
          { sender: output.sender, subject: output.subject, except: output.except, label: output.label, archive: false } : undefined };
      } catch (e) {
        check();
        const message = e instanceof DeskError ? e.message : "Codex 分析未完成，请核对账号、CLI 版本和网络。";
        a.retryAfter = Date.now() + 30 * minute;
        log(a, message);
        this.save(s);
        throw new DeskError(message, 409);
      }
    });
  }
  request(ctx: DeskContext, raw: unknown) {
    return this.track(this.handle(ctx, raw));
  }
  private async handle(ctx: DeskContext, raw: unknown): Promise<unknown> {
    if (!ctx.authorized() || this.abort.signal.aborted) throw new DeskError("授权已失效。", 401);
    const parsed = action.safeParse(raw);
    if (!parsed.success) throw new DeskError("请检查输入，规则需包含发件地址或至少两个主题字符。");
    const data = parsed.data;
    if (data.op === "create") {
      const s = this.snapshots().find(r => r.account.owner === ctx.device && !r.account.connection)
        ?? { account: accountFor(ctx.device, null), revision: 0 };
      const item = newItem(s.account, randomUUID(), data.title);
      item.manual = true;
      s.account.items.push(item);
      this.save(s);
      return { id: item.id };
    }
    if (data.op === "connect") {
      const link = await this.mail.claim(data.code).catch(() => { throw new DeskError("连接码无效、已过期或无法读取钥匙串。"); });
      const old = this.snapshots().find(s => s.account.connection?.address === link.address && s.account.config.provider === link.provider);
      if (!ctx.authorized() || (old && old.account.owner !== ctx.device)) {
        await this.mail.forget(link.reference);
        throw new DeskError("请在原授权设备重新连接。", 403);
      }
      const previous = old?.account.connection;
      const s = old ?? { account: accountFor(ctx.device, link), revision: 0 };
      const a = s.account;
      if (previous && previous.folders.join("\n") !== link.folders.join("\n")) {
        a.cursor = "";
        a.items = a.items.filter(i => i.manual);
        for (const i of a.items) i.messages = [];
        a.config.brief = ""; a.config.citations = [];
      }
      a.connection = link;
      a.config.folders = link.folders; a.config.paused = false; a.next = 0;
      log(a, "已连接只读邮箱");
      this.save(s);
      if (previous) await this.mail.forget(previous.reference);
      return { account: a.key };
    }
    const s = this.get(data.account, ctx, !["read", "update"].includes(data.op));
    const a = s.account, c = a.config;
    switch (data.op) {
      case "disconnect":
        if (a.connection) {
          c.paused = true;
          this.save(s);
          await this.mail.forget(a.connection.reference);
        }
        if (!this.db.prepare("DELETE FROM sources WHERE id=? AND revision=?").run(a.key, s.revision).changes)
          throw new DeskError("数据已变更，请重新断开。", 409);
        return {};
      case "access":
        if (!ctx.devices.some(d => d.id === data.device) && data.grant) throw new DeskError("设备不可用。");
        c.grants = c.grants.filter(d => d !== data.device);
        if (data.grant) c.grants.push(data.device);
        log(a, data.grant ? "已授权设备阅读与跟进" : "已撤销设备");
        break;
      case "sync": return this.sync(s, ctx);
      case "pause":
        c.paused = data.paused; a.next = 0;
        log(a, c.paused ? "已暂停后台作业" : "已恢复后台作业");
        break;
      case "memory":
        c.memory = data.memory;
        log(a, "已更新偏好"); break;
      case "agent": {
        if (data.home && !data.consent) throw new DeskError("请确认是否允许 Codex 处理此来源。");
        let account: AgentAccount | null = null;
        if (data.home) {
          account = await this.agent.inspect(data.home).catch(() => {
            throw new DeskError("无法核验 ChatGPT 登录或额度，请检查所选 Home。");
          });
          if (this.agent.verify && (a.identity !== account.identity || c.home !== account.home || c.model !== account.model)) {
            if (account.remaining == null || account.remaining <= data.reserve) throw new DeskError("额度不足或未知，无法进行首次验证。");
            const verified = account;
            await this.lease("agent", () => this.agent.verify!(verified, this.abort.signal).catch(() => {
              throw new DeskError("Codex 模拟邮件验证失败，未开启分析。请检查内置 CLI 兼容性。");
            }));
          }
        }
        this.get(a.key, ctx, true);
        a.identity = account?.identity ?? "";
        c.home = account?.home ?? ""; c.remaining = account?.remaining ?? null;
        c.model = account?.model ?? ""; c.auto = !!account && data.auto;
        c.reserve = data.reserve; c.daily = data.daily; a.retryAfter = 0;
        log(a, account ? "已绑定 ChatGPT 登录账号" : "已关闭 Codex");
        break;
      }
      case "analyze": {
        const items = [...new Set(data.items)].map(item => a.items.find(i => i.id === item));
        if (items.some(i => !i)) throw new DeskError("来源已失效。", 409);
        if (["ask", "rule"].includes(data.mode) && !data.question) throw new DeskError("请填写问题。");
        return this.analyze(s, data.mode, items as Entry[], data.question, ctx);
      }
      case "read":
      case "update": {
        const item = a.items.find(i => i.id === data.item);
        if (!item) throw new DeskError("事项已失效。", 409);
        if (data.op === "read") {
          if (!a.connection || c.paused || !item.messages.some(m => m.id === data.message)) throw new DeskError("邮件不可用。");
          const body = await this.mail.read(a.connection.reference, [data.message]);
          if (this.get(a.key, ctx).revision !== s.revision) throw new DeskError("数据已变更，请重试。", 409);
          return { text: body[data.message] || "原文已不可用，或没有可读取的文本。" };
        }
        if (item.revision !== data.revision) throw new DeskError("事项已更新，请核对最新内容。", 409);
        delete item.replied;
        item.state = data.state; item.manual = true; item.note = data.note;
        item.remind = data.state === "done" ? null : data.remind;
        item.revision = randomUUID();
        c.brief = ""; c.citations = [];
        log(a, "已更新跟进");
        break;
      }
      case "preview": return preview(a.items, c.rules, data.rule);
      case "install": {
        const result = preview(a.items, c.rules, data.rule);
        if (result.fingerprint !== data.fingerprint || result.conflicts.length) throw new DeskError("预览已变化或存在规则冲突，请重新试跑。", 409);
        c.rules.push({ ...data.rule, id: randomUUID(), enabled: true, created: Date.now() });
        log(a, "已启用本地标签，试跑命中 " + result.matches.length + " 封");
        for (const i of a.items) classifyLocally(a, i);
        break;
      }
      case "remove":
      case "toggle": {
        const target = c.rules.find(r => r.id === data.ruleId);
        if (!target) throw new DeskError("找不到该规则。");
        if (data.op === "toggle") {
          if (data.enabled && preview(a.items, c.rules.filter(r => r !== target), target).conflicts.length) {
            throw new DeskError("存在标签冲突，请先暂停其他重叠规则。", 409);
          }
          target.enabled = data.enabled;
        }
        else c.rules = c.rules.filter(r => r !== target);
        for (const i of a.items) classifyLocally(a, i);
        log(a, "已修改本地规则，邮箱原生规则需单独维护");
        break;
      }
    }
    this.save(s);
    return {};
  }
}
