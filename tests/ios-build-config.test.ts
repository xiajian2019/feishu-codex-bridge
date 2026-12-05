import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Capacitor already depends on the Xcode project parser. Resolve it through the
// declared CLI dependency so this test also works with nested installs.
const capacitorRequire = createRequire(import.meta.resolve("@capacitor/cli/package.json"));
const xcode = capacitorRequire("xcode") as { project(path: string): { parseSync(): void; hash: { project: { objects: Record<string, Record<string, any>> } } } };
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const project = xcode.project(resolve(root, "ios/App/App.xcodeproj/project.pbxproj"));
project.parseSync();
const objects = project.hash.project.objects;
const configurations = ["Debug", "Release", "PersonalDebug", "PersonalRelease"] as const;

function settingsFor(targetName: string, configurationName: string): Record<string, unknown> {
  const target = Object.values(objects.PBXNativeTarget!).find((value) => value?.name === targetName);
  if (!target) throw new Error(`Missing iOS target: ${targetName}`);
  const list = objects.XCConfigurationList![target.buildConfigurationList];
  const entry = list?.buildConfigurations.find((value: { comment: string }) => value.comment === configurationName);
  if (!entry) throw new Error(`Missing ${targetName}/${configurationName} configuration`);
  return objects.XCBuildConfiguration![entry.value].buildSettings;
}

function value(settings: Record<string, unknown>, key: string): string {
  return String(settings[key] ?? "").replace(/^"|"$/g, "");
}

describe("iOS App build configurations", () => {
  for (const configuration of configurations) {
    test(`${configuration} retains the app identity, VPN capability and matching extension groups`, () => {
      const tunnel = settingsFor("BridgePacketTunnel", configuration);
      const share = settingsFor("BridgeShare", configuration);
      for (const target of ["App", "AppVpn"]) {
        const app = settingsFor(target, configuration);
        expect(value(app, "SWIFT_VERSION")).toBe("5.0");
        expect(value(app, "INFOPLIST_FILE")).toBe("App/Info.plist");
        expect(value(app, "CODE_SIGN_ENTITLEMENTS")).toBe("App/App.entitlements");
        expect(value(app, "PRODUCT_BUNDLE_IDENTIFIER")).toBe("dev.feishu.codex.bridge");
        expect(value(app, "CURRENT_PROJECT_VERSION")).toBe(value(tunnel, "CURRENT_PROJECT_VERSION"));
        expect(value(app, "CURRENT_PROJECT_VERSION")).toBe(value(share, "CURRENT_PROJECT_VERSION"));
        expect(value(app, "MARKETING_VERSION")).toBe(value(tunnel, "MARKETING_VERSION"));
        expect(value(app, "MARKETING_VERSION")).toBe(value(share, "MARKETING_VERSION"));
        expect(value(app, "BRIDGE_PACKET_TUNNEL_BUNDLE_IDENTIFIER")).toBe(value(tunnel, "PRODUCT_BUNDLE_IDENTIFIER"));
        expect(value(app, "BRIDGE_SHARE_APP_GROUP")).toBe(value(tunnel, "BRIDGE_SHARE_APP_GROUP"));
        expect(value(app, "BRIDGE_SHARE_APP_GROUP")).toBe(value(share, "BRIDGE_SHARE_APP_GROUP"));
        expect(value(app, "BRIDGE_VPN_KEYCHAIN_GROUP")).toBe(value(tunnel, "BRIDGE_VPN_KEYCHAIN_GROUP"));
        expect(value(app, "SWIFT_ACTIVE_COMPILATION_CONDITIONS").split(/\s+/)).toContain("BRIDGE_TUNNELKIT");
        if (target === "App") {
          expect(value(app, "SWIFT_ACTIVE_COMPILATION_CONDITIONS").split(/\s+/)).toContain("BRIDGE_APP_ONLY_VPN_POC");
        }
      }
    });
  }
});
