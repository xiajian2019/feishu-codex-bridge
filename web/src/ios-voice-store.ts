import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, scopedStorageKey } from "./local-draft-scope.js";

export type VoiceReviewTarget = { sessionId: string; createdAt: number };
export type VoiceReview = { base: string; raw: string; draft: string; updatedAt: number; candidate?: string; candidateKind?: string; branch?: string };
export type VoiceReviewEntry = { target: VoiceReviewTarget; review: VoiceReview };
const REVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
type VoiceStoreState = { memoryReviews: Map<string, string>; handlers: Set<VoiceComposerHandler> };
const voiceStoreState: VoiceStoreState = import.meta.hot?.data.voiceStoreState ?? { memoryReviews: new Map(), handlers: new Set() };
if (import.meta.hot) import.meta.hot.data.voiceStoreState = voiceStoreState;
const memoryReviews = voiceStoreState.memoryReviews;
export function clearVoiceReviewMemory(scope = getLocalDraftScope()): void {
  const prefix = scopedStorageKey("ios-voice-review", "", scope);
  if (!prefix) return;
  for (const key of memoryReviews.keys()) if (key.startsWith(prefix)) memoryReviews.delete(key);
}
if (typeof window !== "undefined") {
  const clearBeforeScopeChange = (): void => clearVoiceReviewMemory();
  window.addEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, clearBeforeScopeChange);
  import.meta.hot?.dispose(() => window.removeEventListener(LOCAL_DRAFT_SCOPE_WILL_CHANGE_EVENT, clearBeforeScopeChange));
}

function readValue(key: string | null): string {
  try { return key ? window.localStorage.getItem(key) ?? "" : ""; } catch { return ""; }
}
function writeValue(key: string | null, value: string, scope: string | null): boolean {
  if (!key || !scope || scope !== getLocalDraftScope()) return false;
  try { window.localStorage.setItem(key, value); return true; } catch { return false; }
}
function termsKey(scope: string | null): string | null { return scopedStorageKey("ios-voice-terms", "", scope); }
function reviewKey(target: VoiceReviewTarget, scope: string | null): string | null {
  return scopedStorageKey("ios-voice-review", JSON.stringify([target.sessionId, target.createdAt]), scope);
}
function parseReview(raw: string, now = Date.now()): VoiceReview | null {
  try {
    const review = JSON.parse(raw) as Partial<VoiceReview>;
    const age = now - Number(review.updatedAt);
    if (typeof review.base !== "string" || typeof review.raw !== "string" || typeof review.draft !== "string"
      || !Number.isFinite(age) || age < 0 || age > REVIEW_TTL_MS) return null;
    return {
      base: review.base, raw: review.raw, draft: review.draft, updatedAt: Number(review.updatedAt),
      ...(typeof review.candidate === "string" ? { candidate: review.candidate } : {}),
      ...(typeof review.candidateKind === "string" ? { candidateKind: review.candidateKind } : {}),
      ...(typeof review.branch === "string" ? { branch: review.branch } : {}),
    };
  } catch { return null; }
}
function latestReview(key: string): VoiceReview | null {
  const memory = parseReview(memoryReviews.get(key) ?? "");
  const stored = parseReview(readValue(key));
  return memory && (!stored || memory.updatedAt >= stored.updatedAt) ? memory : stored;
}
export function readVoiceTerms(scope = getLocalDraftScope()): string {
  return scope && scope === getLocalDraftScope() ? readValue(termsKey(scope)) : "";
}
export function writeVoiceTerms(value: string, scope = getLocalDraftScope()): boolean {
  return writeValue(termsKey(scope), value, scope);
}
export function readVoiceReview(target: VoiceReviewTarget, scope = getLocalDraftScope()): VoiceReview | null {
  if (!scope || scope !== getLocalDraftScope()) return null;
  const key = reviewKey(target, scope);
  return key ? latestReview(key) : null;
}
export function writeVoiceReview(target: VoiceReviewTarget, review: Omit<VoiceReview, "updatedAt"> | VoiceReview, scope = getLocalDraftScope()): boolean {
  const key = reviewKey(target, scope);
  if (!key || !scope || scope !== getLocalDraftScope()) return false;
  const value = JSON.stringify({ ...review, updatedAt: Date.now() });
  const saved = writeValue(key, value, scope);
  if (saved) memoryReviews.delete(key);
  else memoryReviews.set(key, value);
  return saved;
}
/** Existing reviews already use per-scope, per-Session keys; no second index or migration is needed. */
export function listVoiceReviews(scope = getLocalDraftScope()): VoiceReviewEntry[] {
  if (!scope || scope !== getLocalDraftScope()) return [];
  const prefix = scopedStorageKey("ios-voice-review", "", scope);
  if (!prefix) return [];
  const entries: VoiceReviewEntry[] = [];
  try {
    const storage = window.localStorage;
    const keys = new Set(memoryReviews.keys());
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key) keys.add(key);
    }
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      try {
        const target = JSON.parse(decodeURIComponent(key.slice(prefix.length))) as unknown;
        if (!Array.isArray(target) || target.length !== 2 || typeof target[0] !== "string" || !target[0]
          || typeof target[1] !== "number" || !Number.isSafeInteger(target[1])) continue;
        const review = latestReview(key);
        if (review) entries.push({ target: { sessionId: target[0], createdAt: target[1] }, review });
      } catch { /* Skip malformed keys, preserving existing storage. */ }
    }
  } catch {
    for (const [key, raw] of memoryReviews) {
      if (!key.startsWith(prefix)) continue;
      try {
        const target = JSON.parse(decodeURIComponent(key.slice(prefix.length))) as unknown;
        const review = parseReview(raw);
        if (Array.isArray(target) && typeof target[0] === "string" && typeof target[1] === "number" && Number.isSafeInteger(target[1]) && review) {
          entries.push({ target: { sessionId: target[0], createdAt: target[1] }, review });
        }
      } catch { /* Skip malformed in-memory keys. */ }
    }
  }
  return entries.sort((a, b) => b.review.updatedAt - a.review.updatedAt);
}

export type VoiceApplyResult = "applied" | "draft-changed" | "busy" | "scope-changed" | "not-open";
export type VoiceApplyRequest = VoiceReviewTarget & { scope: string; expected: string; replacement: string };
type VoiceComposerHandler = (request: VoiceApplyRequest) => Exclude<VoiceApplyResult, "scope-changed" | "not-open"> | null;
const voiceComposerHandlers = voiceStoreState.handlers;
export function registerVoiceComposer(handler: VoiceComposerHandler): () => void {
  voiceComposerHandlers.add(handler);
  return () => { voiceComposerHandlers.delete(handler); };
}
export function applyVoiceReview(request: VoiceApplyRequest): VoiceApplyResult {
  if (request.scope !== getLocalDraftScope()) return "scope-changed";
  for (const handler of voiceComposerHandlers) {
    const result = handler(request);
    if (result) return result;
  }
  return "not-open";
}
/** Only the mounted composer for this exact device, server, and Session can mutate its live draft. */
export function applyVoiceReviewToComposer(request: VoiceApplyRequest, context: {
  scope: string | null; sessionId: string | null; createdAt: number | null; busy: boolean;
  getText: () => string; setText: (value: string) => void; onDraftUserAction: () => void;
}): Exclude<VoiceApplyResult, "scope-changed" | "not-open"> | null {
  if (request.scope !== getLocalDraftScope() || request.scope !== context.scope || request.sessionId !== context.sessionId || request.createdAt !== context.createdAt) return null;
  if (context.busy) return "busy";
  if (context.getText() !== request.expected) return "draft-changed";
  context.onDraftUserAction();
  context.setText(request.replacement);
  return "applied";
}
