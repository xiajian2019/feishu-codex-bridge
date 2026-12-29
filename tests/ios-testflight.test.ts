import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticationArguments,
  exportOptionsPlist,
  parseOptions,
  readAppProjectSettings,
  resolveAuthentication,
  shouldCheckInternalGroup,
} from "../scripts/ios-testflight.mjs";
import { readIosDevelopmentTeam } from "../scripts/ios-signing-config.mjs";

describe("iOS TestFlight upload", () => {
  test("reads the App PersonalRelease identity from the current Xcode project", () => {
    const settings = readAppProjectSettings(undefined, { BRIDGE_IOS_DEVELOPMENT_TEAM: "TEAM123456" });
    expect(settings).toEqual({
      bundleId: "dev.feishu.codex.bridge",
      buildNumber: "1",
      marketingVersion: "1.0",
      teamId: "TEAM123456",
    });
  });

  test("reads a target configuration with a base xcconfig reference", () => {
    const source = `
      000000000000000000000001 /* PersonalRelease */ = {
        isa = XCBuildConfiguration;
        baseConfigurationReference = 000000000000000000000099 /* Signing.xcconfig */;
        buildSettings = {
          CURRENT_PROJECT_VERSION = 7;
          INFOPLIST_FILE = App/Info.plist;
          MARKETING_VERSION = 2.0;
          PRODUCT_BUNDLE_IDENTIFIER = dev.feishu.codex.bridge;
          PRODUCT_NAME = "$(TARGET_NAME)";
        };
        name = PersonalRelease;
      };
    `;
    expect(readAppProjectSettings(source, { BRIDGE_IOS_DEVELOPMENT_TEAM: "TEAM123456" })).toEqual({
      bundleId: "dev.feishu.codex.bridge",
      buildNumber: "7",
      marketingVersion: "2.0",
      teamId: "TEAM123456",
    });
  });

  test("reads the signing team from the environment and rejects invalid values", () => {
    expect(readIosDevelopmentTeam({})).toBeNull();
    expect(readIosDevelopmentTeam({ BRIDGE_IOS_DEVELOPMENT_TEAM: " TEAM123456 " })).toBe("TEAM123456");
    expect(() => readIosDevelopmentTeam({ BRIDGE_IOS_DEVELOPMENT_TEAM: "invalid" })).toThrow("BRIDGE_IOS_DEVELOPMENT_TEAM");
  });

  test("parses safe archive and upload options", () => {
    expect(parseOptions([
      "--build-number", "12",
      "--archive-path", "ios/App/build/testflight/Bridge.xcarchive",
      "--export-path", "ios/App/build/testflight/export",
      "--internal-only",
      "--skip-mobile-build",
      "--no-provisioning-updates",
    ])).toMatchObject({
      buildNumber: 12,
      archivePath: "ios/App/build/testflight/Bridge.xcarchive",
      exportPath: "ios/App/build/testflight/export",
      internalOnly: true,
      skipMobileBuild: true,
      allowProvisioningUpdates: false,
    });
    expect(parseOptions(["--upload-only", "--archive-path", "Bridge.xcarchive"]).uploadOnly).toBe(true);
    expect(() => parseOptions(["--upload-only"])).toThrow("--upload-only 必须");
    expect(() => parseOptions(["--archive-only", "--upload-only", "--archive-path", "Bridge.xcarchive"])).toThrow("不能同时");
    expect(() => parseOptions(["--build-number", "0"])).toThrow("正整数");
    expect(() => parseOptions(["--check", "--build-number", "2"])).toThrow("--check");
  });

  test("checks the group once for direct internal uploads and delegates managed uploads", () => {
    for (const args of [["--internal-only"], ["--internal-only", "--upload-only", "--archive-path", "Example.xcarchive"]]) {
      const opts = parseOptions(args);
      expect(shouldCheckInternalGroup(opts, {})).toBe(true);
      expect(shouldCheckInternalGroup(opts, { BRIDGE_IOS_TESTFLIGHT_MANAGED: "1" })).toBe(false);
    }
    for (const args of [[], ["--check", "--internal-only"], ["--archive-only", "--internal-only"]]) {
      expect(shouldCheckInternalGroup(parseOptions(args), {})).toBe(false);
    }
  });

  test("checks the actual uploaded archive outside the lock, without repeating a managed upload", () => {
    if (process.platform !== "darwin") return;
    const root = mkdtempSync(join(tmpdir(), "bridge-testflight-cli-"));
    const scripts = join(root, "scripts");
    const project = join(root, "ios/App/App.xcodeproj");
    const archive = join(root, "old.xcarchive");
    const app = join(archive, "Products/Applications/App.app");
    const trace = join(root, "trace");
    try {
      for (const directory of [scripts, join(root, "src"), join(project, "xcshareddata/xcschemes"), app]) {
        mkdirSync(directory, { recursive: true });
      }
      for (const file of ["ios-testflight.mjs", "ios-auto-renew.mjs", "ios-signing-config.mjs"]) {
        copyFileSync(join(import.meta.dir, "..", "scripts", file), join(scripts, file));
      }
      writeFileSync(join(project, "project.pbxproj"), `/* PersonalRelease */ = {
        isa = XCBuildConfiguration;
        buildSettings = {
          CURRENT_PROJECT_VERSION = 1;
          INFOPLIST_FILE = App/Info.plist;
          MARKETING_VERSION = 2.0;
          PRODUCT_NAME = App;
          PRODUCT_BUNDLE_IDENTIFIER = com.example.fixture;
        };
        name = PersonalRelease;
      };`);
      writeFileSync(join(project, "xcshareddata/xcschemes/App.xcscheme"), 'buildConfiguration = "PersonalRelease"');
      writeFileSync(join(app, "Info.plist"), JSON.stringify({
        CFBundleIdentifier: "com.example.fixture", CFBundleShortVersionString: "1.2", CFBundleVersion: "3",
      }));
      writeFileSync(join(root, "xcodebuild"), '#!/bin/sh\n[ "$1" = "-exportArchive" ] || exit 3\necho export >> "$TRACE"\nexit 0\n', { mode: 0o700 });
      writeFileSync(join(root, "src/app-store-connect-testflight.ts"), `
        import { appendFileSync } from "node:fs";
        export const testflightGroupName = () => "测试";
        export class AppStoreConnectTestflightClient {
          async attachBuildToInternalGroup(...args) {
            if (process.env.BRIDGE_IOS_SIGNING_LOCK_HELD) throw Error("still locked");
            appendFileSync(process.env.TRACE, JSON.stringify(args) + "\\n");
            if (process.env.HOLD) throw Error("等待出口合规");
          }
        }
      `);
      function run(extra: Record<string, string>) {
        writeFileSync(trace, "");
        const result = spawnSync(process.execPath, [join(scripts, "ios-testflight.mjs"),
          "--internal-only", "--upload-only", "--archive-path", archive], {
          encoding: "utf8", cwd: root, timeout: 10_000,
          env: { HOME: root, PATH: root, TRACE: trace, BRIDGE_IOS_TESTFLIGHT_BUNDLE_ID: "com.example.fixture",
            BRIDGE_IOS_DEVELOPMENT_TEAM: "TEAM123456", APP_STORE_CONNECT_API_KEY_ID: "unused",
            APP_STORE_CONNECT_API_ISSUER_ID: "unused", APP_STORE_CONNECT_API_KEY_PATH: trace, ...extra },
        });
        return { code: result.status, trace: readFileSync(trace, "utf8").trim(), error: result.stderr };
      }
      const confirmation = 'export\n["com.example.fixture",3,"测试","1.2"]';
      expect(run({})).toMatchObject({ code: 0, trace: confirmation });
      expect(run({ BRIDGE_IOS_TESTFLIGHT_MANAGED: "1" })).toMatchObject({ code: 0, trace: "export" });
      expect(run({ HOLD: "1" })).toMatchObject({ code: 2, trace: confirmation, error: expect.stringContaining("上传已成功") });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generates a valid upload-only export options plist", () => {
    const directory = mkdtempSync(join(tmpdir(), "bridge-ios-testflight-test-"));
    const file = join(directory, "ExportOptions.plist");
    try {
      writeFileSync(file, exportOptionsPlist({ internalOnly: true, teamId: "TEAM123456" }));
      expect(spawnSync("/usr/bin/plutil", ["-lint", file]).status).toBe(0);
      const json = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" });
      expect(JSON.parse(json.stdout)).toEqual({
        destination: "upload",
        method: "app-store-connect",
        signingStyle: "automatic",
        uploadSymbols: true,
        teamID: "TEAM123456",
        testFlightInternalTestingOnly: true,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("accepts a complete API key without reading or printing its contents", () => {
    const authentication = resolveAuthentication({}, {
      APP_STORE_CONNECT_API_KEY_PATH: process.execPath,
      APP_STORE_CONNECT_API_KEY_ID: "KEY123",
      APP_STORE_CONNECT_API_ISSUER_ID: "ISSUER123",
    });
    expect(authentication).toEqual({ path: process.execPath, id: "KEY123", issuer: "ISSUER123" });
    expect(authenticationArguments(authentication!)).toEqual([
      "-authenticationKeyPath", process.execPath,
      "-authenticationKeyID", "KEY123",
      "-authenticationKeyIssuerID", "ISSUER123",
    ]);
    expect(() => resolveAuthentication({}, {
      APP_STORE_CONNECT_API_KEY_PATH: process.execPath,
      APP_STORE_CONNECT_API_KEY_ID: "KEY123",
    })).toThrow("需要同时提供");
  });
});
