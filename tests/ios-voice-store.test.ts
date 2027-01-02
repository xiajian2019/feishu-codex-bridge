import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getLocalDraftScope, scopedStorageKey, setLocalDraftScope } from "../web/src/local-draft-scope.js";
import { applyVoiceReview, applyVoiceReviewToComposer, clearVoiceReviewMemory, listVoiceReviews, readVoiceReview, readVoiceTerms, registerVoiceComposer, writeVoiceReview, writeVoiceTerms } from "../web/src/ios-voice-store.js";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let rows: Map<string, string>;
const target = { sessionId: "$voice-1", createdAt: 42 };
const sample = { base: "原草稿", raw: "原始转写", draft: "原草稿\n原始转写" };
beforeEach(() => {
  rows = new Map();
  const window = Object.assign(new EventTarget(), { localStorage: {
    get length() { return rows.size; }, key: (index: number) => [...rows.keys()][index] ?? null,
    getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, value); },
    removeItem: (key: string) => { rows.delete(key); },
  } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  setLocalDraftScope("A".repeat(32), "https://bridge-a.fixture");
});
afterEach(() => {
  clearVoiceReviewMemory();
  setLocalDraftScope(null);
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
});

describe("iOS voice management storage", () => {
  it("reads existing per-Session reviews and isolates terms and reviews across environments", () => {
    const scopeA = getLocalDraftScope()!;
    expect(writeVoiceTerms("项目词 => 项目术语")).toBe(true);
    expect(writeVoiceReview(target, sample)).toBe(true);
    expect(readVoiceReview(target)?.raw).toBe("原始转写");
    const key = scopedStorageKey("ios-voice-review", JSON.stringify([target.sessionId, target.createdAt]))!;
    rows.set(key, JSON.stringify({ ...sample, raw: "其他页面的新转写", updatedAt: Date.now() }));
    expect(readVoiceReview(target)?.raw).toBe("其他页面的新转写");
    expect(listVoiceReviews()).toHaveLength(1);
    const legacy = { sessionId: "$voice-old", createdAt: 43 };
    rows.set(scopedStorageKey("ios-voice-review", JSON.stringify([legacy.sessionId, legacy.createdAt]))!, JSON.stringify({ ...sample, updatedAt: Date.now() }));
    rows.set(scopedStorageKey("ios-voice-review", JSON.stringify(["$expired", 44]))!, JSON.stringify({ ...sample, updatedAt: Date.now() - 8 * 86_400_000 }));
    expect(listVoiceReviews().map((item) => item.target.sessionId).sort()).toEqual(["$voice-1", "$voice-old"]);
    setLocalDraftScope("B".repeat(32), "https://bridge-b.fixture");
    expect(readVoiceTerms()).toBe(""); expect(listVoiceReviews()).toEqual([]);
    expect(readVoiceReview(target, scopeA)).toBeNull();
    expect(writeVoiceTerms("不应写入", scopeA)).toBe(false);
    clearVoiceReviewMemory(scopeA);
  });

  it("keeps the original in scoped memory if storage is unavailable", () => {
    const fake = window.localStorage as Storage;
    fake.setItem = () => { throw new Error("quota"); };
    expect(writeVoiceReview(target, sample)).toBe(false);
    expect(readVoiceReview(target)?.raw).toBe(sample.raw);
    expect(listVoiceReviews()[0]?.review.raw).toBe(sample.raw);
    clearVoiceReviewMemory();
    expect(readVoiceReview(target)).toBeNull();
  });
});

describe("applying a reviewed voice draft", () => {
  it("requires the original scope, Session identity, idle composer and unchanged draft", () => {
    const scope = getLocalDraftScope()!;
    let text = sample.draft, busy = false, changes = 0;
    const dispose = registerVoiceComposer((request) => applyVoiceReviewToComposer(request, {
      scope, sessionId: target.sessionId, createdAt: target.createdAt, busy,
      getText: () => text, setText: (value) => { text = value; }, onDraftUserAction: () => { changes += 1; },
    }));
    const request = { ...target, scope, expected: sample.draft, replacement: "原草稿\n译文" };
    try {
      expect(applyVoiceReview({ ...request, scope: "other" })).toBe("scope-changed");
      expect(applyVoiceReview({ ...request, sessionId: "$other" })).toBe("not-open");
      expect(applyVoiceReview({ ...request, createdAt: 43 })).toBe("not-open");
      text = "用户改过的草稿";
      expect(applyVoiceReview(request)).toBe("draft-changed");
      text = sample.draft; busy = true;
      expect(applyVoiceReview(request)).toBe("busy");
      busy = false;
      expect(applyVoiceReview(request)).toBe("applied");
      expect(text).toBe("原草稿\n译文"); expect(changes).toBe(1);
    } finally { dispose(); }
    expect(applyVoiceReview(request)).toBe("not-open");
  });
});
