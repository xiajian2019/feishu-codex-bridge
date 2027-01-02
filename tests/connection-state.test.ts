import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setLocalDraftScope } from "../web/src/local-draft-scope.js";

import {
  cacheBridgeJson,
  bridgeTransportMayBeReachable,
  getBridgeConnectionSnapshot,
  isTransientBridgeFailure,
  markBridgeCacheFallback,
  markBridgeRequestFailure,
  markBridgeRequestSuccess,
  readCachedBridgeJson,
  shouldCacheBridgeGet,
} from "../web/src/connection-state.js";
import { getJson } from "../web/src/api.js";

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
beforeEach(() => setLocalDraftScope("a".repeat(43), "https://one.fixture"));

afterEach(() => {
  setLocalDraftScope(null);
  if (originalStorage) Object.defineProperty(globalThis, "sessionStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "sessionStorage");
  if (originalFetch) Object.defineProperty(globalThis, "fetch", originalFetch);
  else Reflect.deleteProperty(globalThis, "fetch");
});

function installStorage(): Map<string, string> {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
  return values;
}

describe("Bridge connection state cache", () => {
  it("caches JSON reads but excludes auth, streams, and terminal endpoints", () => {
    expect(shouldCacheBridgeGet("/api/task-panel?limit=50")).toBe(true);
    expect(shouldCacheBridgeGet("/api/auth/status")).toBe(false);
    expect(shouldCacheBridgeGet("/api/events")).toBe(false);
    expect(shouldCacheBridgeGet("/api/codex/usage-summary")).toBe(false);
    expect(shouldCacheBridgeGet("/api/codex/usage-summary?progress=1")).toBe(false);
    expect(shouldCacheBridgeGet("/tmux-dashboard/terminal")).toBe(false);
  });

  it("keeps a bounded session snapshot available during a temporary API outage", () => {
    const values = installStorage();
    const url = "/api/task-panel?limit=50&offset=0";
    const payload = { items: [{ task_guid: "cached-task" }], total: 1 };
    cacheBridgeJson(url, payload);
    expect(readCachedBridgeJson<typeof payload>(url)).toEqual(payload);
    expect(values.size).toBe(1);
    markBridgeCacheFallback();
  });

  it("returns a cached GET response when the API cannot be reached", async () => {
    installStorage();
    const url = "/api/projects";
    const payload = { projects: [{ name: "cached" }] };
    cacheBridgeJson(url, payload);
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch,
    });
    await expect(getJson<typeof payload>(url)).resolves.toEqual(payload);
  });

  it("never replays or stores job state requested with no-store", async () => {
    const values = installStorage();
    const url = "/api/mobile/apps?view=web";
    cacheBridgeJson(url, { apps: [{ web: { state: "succeeded" } }] });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true, value: async () => Response.json({ error: "暂不可用" }, { status: 503 }),
    });
    await expect(getJson(url, { cache: "no-store" })).rejects.toThrow("暂不可用");
    values.clear();
    Object.defineProperty(globalThis, "fetch", {
      configurable: true, value: async () => Response.json({ apps: [] }),
    });
    await expect(getJson(url, { cache: "no-store" })).resolves.toEqual({ apps: [] });
    expect(values.size).toBe(0);
  });

  it("does not classify aborts or client validation errors as network loss", () => {
    expect(isTransientBridgeFailure(new DOMException("cancelled", "AbortError"))).toBe(false);
    expect(isTransientBridgeFailure(new DOMException("timed out", "TimeoutError"))).toBe(false);
    expect(isTransientBridgeFailure(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientBridgeFailure(new Error("bad request"), 422)).toBe(false);
    expect(isTransientBridgeFailure(new Error("gateway down"), 503)).toBe(true);
  });

  it("separates authentication and HTTP failures from a network outage", () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const windowEvents = new EventTarget();
    let vpnRequests = 0;
    windowEvents.addEventListener("bridge:api-network-unreachable", () => { vpnRequests += 1; });
    Object.defineProperty(globalThis, "window", { configurable: true, value: windowEvents });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
    try {
      markBridgeRequestFailure(new Error("unauthorized"), 401);
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: "api-auth-failed", browserOnline: true });
      expect(vpnRequests).toBe(0);

      markBridgeRequestFailure(new Error("gateway"), 503);
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: "api-response-error", browserOnline: true });
      expect(vpnRequests).toBe(0);

      markBridgeRequestFailure(new TypeError("Failed to fetch"));
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: "api-network-unreachable", browserOnline: true, target: "unknown" });
      expect(vpnRequests).toBe(0);

      windowEvents.dispatchEvent(new Event("bridge:mobile-vpn-target-unreachable"));
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: "target-unreachable", target: "unreachable" });
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: false } });
      markBridgeRequestSuccess();
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: null, api: "connected", target: "reachable", browserOnline: true });
      expect(bridgeTransportMayBeReachable()).toBe(true);

      // A stale offline hint must not suppress a real transport failure.
      markBridgeRequestFailure(new TypeError("Failed to fetch"));
      expect(getBridgeConnectionSnapshot()).toMatchObject({ failureKind: "browser-offline", browserOnline: false });
      expect(vpnRequests).toBe(0);
      markBridgeRequestFailure(new TypeError("Failed to fetch"));
      expect(vpnRequests).toBe(0);
      markBridgeRequestSuccess();
      markBridgeRequestFailure(new DOMException("cancelled", "AbortError"));
      expect(vpnRequests).toBe(0);
      markBridgeRequestSuccess();
      markBridgeRequestFailure(new DOMException("probe aborted", "AbortError"), undefined, { notifyNetworkRecovery: true });
      expect(vpnRequests).toBe(1);
      markBridgeRequestFailure(new Error("unauthorized"), 401);
      expect(vpnRequests).toBe(1);
      markBridgeRequestFailure(new TypeError("Failed to fetch"));
      expect(vpnRequests).toBe(1);
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  it("falls back for an HTML gateway error but rejects a successful empty response", async () => {
    installStorage();
    cacheBridgeJson("/api/projects", { projects: ["cached"] });
    globalThis.fetch = (async () => new Response("<html>gateway unavailable</html>", { status: 502 })) as typeof fetch;
    await expect(getJson("/api/projects")).resolves.toEqual({ projects: ["cached"] });
    globalThis.fetch = (async () => new Response("")) as typeof fetch;
    await expect(getJson("/api/projects")).rejects.toThrow("空响应");
  });
});
