import { describe, expect, test } from "bun:test";
import { AppStoreConnectTestflightClient, TestflightComplianceError } from "../src/app-store-connect-testflight.js";

const bundle = "com.example.app";
const groupName = "测试";
const membership = "/v1/betaGroups/group-1/builds";
const assign = "/v1/builds/build-1/relationships/betaGroups";
const expected = { appId: "app-1", buildId: "build-1", betaGroupId: "group-1", betaGroupName: groupName };

function fixture() {
  const state = {
    bundle, groupName, automatic: false, internal: true, processing: "VALID",
    beta: "READY_FOR_BETA_TESTING", member: false, expired: false, delayed: 0, firstProcessing: false,
    version: "1.0", platform: "IOS", secondPage: false, writeResponse: 204,
  };
  let reads = 0;
  let writes = 0;
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(method + " " + url.pathname);
    expect(url.origin).toBe("https://api.test");
    if (url.pathname === "/v1/apps") {
      expect(url.searchParams.get("filter[bundleId]")).toBe(bundle);
      return Response.json({ data: [{ type: "apps", id: "app-1", attributes: { bundleId: state.bundle } }] });
    }
    if (url.pathname === "/v1/betaGroups") {
      expect(url.searchParams.get("filter[app]")).toBe("app-1");
      expect(url.searchParams.get("filter[isInternalGroup]")).toBe("true");
      return Response.json({ data: [{ type: "betaGroups", id: "group-1", attributes: {
        name: state.groupName, isInternalGroup: state.internal, hasAccessToAllBuilds: state.automatic,
      } }] });
    }
    if (url.pathname === "/v1/builds") {
      expect(url.searchParams.get("filter[app]")).toBe("app-1");
      expect(url.searchParams.get("filter[version]")).toBe("3");
      expect(url.searchParams.get("filter[preReleaseVersion.platform]")).toBe("IOS");
      expect(url.searchParams.get("include")).toBe("preReleaseVersion,buildBetaDetail");
      const processingState = ++reads === 1 && state.firstProcessing ? "PROCESSING" : state.processing;
      const preReleaseVersion = { type: "preReleaseVersions", id: "version-1" };
      const buildBetaDetail = { type: "buildBetaDetails", id: "details-1" };
      return Response.json({
        data: [{ type: "builds", id: "build-1", attributes: { version: "3", processingState, expired: state.expired },
          relationships: { preReleaseVersion: { data: preReleaseVersion }, buildBetaDetail: { data: buildBetaDetail } } }],
        included: [
          { type: "buildBetaDetails", id: "unrelated", attributes: { internalBuildState: "IN_BETA_TESTING" } },
          { ...preReleaseVersion, attributes: { version: state.version, platform: state.platform } },
          { ...buildBetaDetail, attributes: { internalBuildState: state.beta } },
        ],
      });
    }
    if (url.pathname === membership && method === "GET") {
      if (state.secondPage && !url.searchParams.has("cursor")) {
        return Response.json({ data: [], links: { next: "https://api.test" + membership + "?cursor=next" } });
      }
      const included = state.member || (state.automatic || writes > 0) && state.delayed-- <= 0;
      return Response.json({ data: included ? [{ type: "builds", id: "build-1" }] : [] });
    }
    if (url.pathname === assign && method === "POST") {
      expect(JSON.parse(String(init?.body))).toEqual({ data: [{ type: "betaGroups", id: "group-1" }] });
      writes++;
      return state.writeResponse === 204 ? new Response(null, { status: 204 })
        : Response.json({ errors: [{ detail: "拒绝关联" }] }, { status: state.writeResponse });
    }
    throw new Error("unexpected " + calls.at(-1));
  };
  const client = new AppStoreConnectTestflightClient({
    keyPath: "unused", keyId: "unused", issuerId: "unused",
    apiRoot: "https://api.test", tokenProvider: () => "test-token", fetcher,
    pollIntervalMs: 0, maxAttempts: 3,
  });
  const run = () => client.attachBuildToInternalGroup(bundle, 3, groupName, "1.0");
  return { state, calls, run, writes: () => writes };
}

describe("AppStoreConnectTestflightClient", () => {
  test("waits for processing, writes once and confirms a manual group from its build list", async () => {
    const f = fixture();
    f.state.firstProcessing = true;
    f.state.delayed = 1;
    await expect(f.run()).resolves.toEqual(expected);
    expect(f.writes()).toBe(1);
    expect(f.calls.filter(path => path === "GET " + membership)).toHaveLength(3);
    expect(f.calls).not.toContain("GET " + assign);
  });

  test("checks automatic delivery until visible without writing", async () => {
    const f = fixture();
    f.state.automatic = true;
    f.state.delayed = 2;
    await expect(f.run()).resolves.toEqual(expected);
    expect(f.calls.filter(path => path === "GET " + membership)).toHaveLength(3);
    expect(f.writes()).toBe(0);
  });

  test("finds membership on a later page and does not duplicate it", async () => {
    const f = fixture();
    f.state.secondPage = f.state.member = true;
    await expect(f.run()).resolves.toEqual(expected);
    expect(f.calls.filter(path => path === "GET " + membership)).toHaveLength(2);
    expect(f.writes()).toBe(0);
  });

  test("does not equate an all-builds setting or a 204 with actual membership", async () => {
    for (const automatic of [true, false]) {
      const f = fixture();
      f.state.automatic = automatic;
      f.state.delayed = 20;
      await expect(f.run()).rejects.toThrow("无需重新上传");
      expect(f.writes()).toBe(automatic ? 0 : 1);
    }
  });

  test("distinguishes a concurrent assignment from a rejected group", async () => {
    const first = fixture();
    first.state.writeResponse = 409;
    await expect(first.run()).resolves.toEqual(expected);
    const second = fixture();
    second.state.writeResponse = 403;
    second.state.delayed = 20;
    await expect(second.run()).rejects.toThrow("拒绝关联");
    expect(second.writes()).toBe(1);
  });

  test("reports missing or in-review compliance even on a VALID build, then resumes without a new upload", async () => {
    for (const beta of ["MISSING_EXPORT_COMPLIANCE", "IN_EXPORT_COMPLIANCE_REVIEW"]) {
      const f = fixture();
      f.state.beta = beta;
      await expect(f.run()).rejects.toBeInstanceOf(TestflightComplianceError);
      expect(f.calls.every(path => path.startsWith("GET "))).toBe(true);
      f.state.beta = "IN_BETA_TESTING";
      f.state.member = true;
      await expect(f.run()).resolves.toEqual(expected);
      expect(f.writes()).toBe(0);
    }
  });

  test("does not write for a mismatched app, group, version, platform or ineligible build", async () => {
    for (const override of [
      { bundle: "another.app" }, { groupName: "其他群组" }, { internal: false }, { version: "2.0" },
      { platform: "MAC_OS" }, { expired: true }, { processing: "INVALID" }, { beta: "PROCESSING_EXCEPTION" },
      { beta: "EXPIRED" }, { beta: "PROCESSING" }, { beta: "UNKNOWN" },
    ]) {
      const f = fixture();
      Object.assign(f.state, override);
      await expect(f.run()).rejects.toThrow();
      expect(f.calls.every(path => path.startsWith("GET "))).toBe(true);
    }
  });
});
