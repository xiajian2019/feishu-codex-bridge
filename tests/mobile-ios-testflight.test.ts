import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TestflightComplianceError } from "../src/app-store-connect-testflight.js";
import { MobileIosTestflight } from "../src/mobile-ios-testflight.js";
import type { StoredIosTestflightApp } from "../src/types.js";

const fixtureApp: StoredIosTestflightApp = {
  id: "fixture", name: "fixture", app_store_name: "fixture", source_path: "/tmp/fixture", project_path: "/tmp/fixture/App.xcodeproj",
  build_directory: "/tmp/fixture/build", public_directory: "/tmp/fixture/public", bundle_id: "com.example.fixture", team_id: "AAAAAAAAAA",
  scheme: "App", configuration: "Release", target_name: "App", info_plist_path: "App/Info.plist", enabled: true, internal_only: true,
  created_at: "", updated_at: "",
};

describe("MobileIosTestflight", () => {
  test("rejects invalid build numbers before starting a process", () => {
    const service = new MobileIosTestflight();
    expect(() => service.startUpload(fixtureApp, 0)).toThrow("正整数");
    expect(() => service.startUpload(fixtureApp, "2")).toThrow("正整数");
  });

  test("reports status without exposing credentials", () => {
    const status = new MobileIosTestflight().status(fixtureApp);
    expect(status).not.toHaveProperty("authenticationKeyPath");
    expect(status).not.toHaveProperty("apiKey");
    expect(status.state).toBe("idle");
    expect(status.nextBuildNumber).toBeGreaterThan(0);
  });

  test("reuses the project build number after a failure before archiving", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-testflight-build-number-"));
    const project = join(root, "OneHandKit.xcodeproj");
    const buildDirectory = join(root, "build");
    mkdirSync(project, { recursive: true });
    mkdirSync(buildDirectory, { recursive: true });
    writeFileSync(join(project, "project.pbxproj"), `/* Release */ = {
      isa = XCBuildConfiguration;
      baseConfigurationReference = Signing.xcconfig;
      buildSettings = {
        CURRENT_PROJECT_VERSION = 1;
        INFOPLIST_FILE = OneHandKit/Info.plist;
        PRODUCT_NAME = "$(TARGET_NAME)";
      };
      name = Release;
    };`);
    writeFileSync(join(buildDirectory, ".bridge-web-upload-fixture.json"), JSON.stringify({ state: "failed", buildNumber: 1 }));
    try {
      const status = new MobileIosTestflight().status({
        ...fixtureApp,
        project_path: project,
        build_directory: buildDirectory,
        public_directory: join(root, "public"),
        configuration: "Release",
        target_name: "OneHandKit",
        info_plist_path: "OneHandKit/Info.plist",
      });
      expect(status.nextBuildNumber).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rechecks the original group and version after an export hold without repeating uploads", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bridge-testflight-recovery-"));
    const app = { ...fixtureApp, build_directory: directory };
    const path = join(directory, ".bridge-web-upload-fixture.json");
    const calls: unknown[][] = [];
    let blocked = true;
    const api = {
      async attachBuildToInternalGroup(bundle: string, number: number, group: string, version?: string) {
        calls.push([bundle, number, group, version]);
        if (blocked) throw new TestflightComplianceError(number, "MISSING_EXPORT_COMPLIANCE");
        return { appId: "app", buildId: "build", betaGroupId: "group", betaGroupName: group };
      },
    };
    try {
      writeFileSync(path, JSON.stringify({ state: "succeeded", buildNumber: 8, marketingVersion: "1.0",
        bundleId: app.bundle_id, betaGroupName: "原群组", betaGroupState: "failed" }));
      const service = new MobileIosTestflight(api);
      expect(service.status(app).betaGroupState).toBe("pending");
      expect(service.status(app).betaGroupState).toBe("pending");
      expect(service.hasActiveOperations).toBe(true);
      expect(() => service.startUpload(app)).toThrow("等待内部群组关联");
      await Bun.sleep(0);
      expect(service.hasActiveOperations).toBe(false);
      const held = service.status(app);
      expect(held).toMatchObject({ state: "succeeded", betaGroupState: "compliance", buildNumber: 8, nextBuildNumber: 9 });
      expect(held.message).toContain("出口合规");
      expect(calls).toEqual([[app.bundle_id, 8, "原群组", "1.0"]]);

      blocked = false;
      const restarted = new MobileIosTestflight(api);
      expect(restarted.status(app).betaGroupState).toBe("pending");
      await Bun.sleep(0);
      expect(restarted.status(app)).toMatchObject({ state: "succeeded", betaGroupState: "added", betaGroupName: "原群组", buildNumber: 8 });
      expect(calls).toEqual(Array(2).fill([app.bundle_id, 8, "原群组", "1.0"]));
      expect(JSON.parse(readFileSync(path, "utf8")).betaGroupState).toBe("added");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("does not associate a previous receipt with an edited or disabled app", () => {
    const directory = mkdtempSync(join(tmpdir(), "bridge-testflight-target-"));
    const app = { ...fixtureApp, build_directory: directory };
    let called = false;
    const service = new MobileIosTestflight({
      async attachBuildToInternalGroup() { called = true; throw new Error("unexpected write"); },
    });
    try {
      writeFileSync(join(directory, ".bridge-web-upload-fixture.json"), JSON.stringify({
        state: "succeeded", buildNumber: 4, bundleId: app.bundle_id, betaGroupState: "failed",
      }));
      service.status({ ...app, enabled: false });
      service.status({ ...app, bundle_id: "com.example.other" });
      expect(called).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
