import { mergeConfig } from "vite";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import webConfig from "./vite.config.js";

const build = Number(process.env.BRIDGE_WEB_BUILD ?? Date.now());
if (!Number.isSafeInteger(build) || build < 1) throw new Error("BRIDGE_WEB_BUILD 必须是正整数。");
const keyPath = join(process.env.BRIDGE_WEB_SIGNING_DIR || join(homedir(), ".config/feishu-codex-bridge/web-signing"), "public.der");
const config = mergeConfig(webConfig, {
  define: {
    "import.meta.env.VITE_BRIDGE_WEB_BUILD": JSON.stringify(String(build)),
    "import.meta.env.VITE_BRIDGE_MOBILE": JSON.stringify("true"),
    "import.meta.env.VITE_BRIDGE_FRONTEND_VERSION": JSON.stringify(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version),
    "import.meta.env.VITE_BRIDGE_FRONTEND_BUILD": JSON.stringify(process.env.BRIDGE_FRONTEND_BUILD || new Date().toISOString()),
  },
  plugins: [{
    name: "bridge-mobile-viewport",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "bridge-shell.json", source: JSON.stringify({ build,
        publicKey: existsSync(keyPath) ? readFileSync(keyPath).toString("base64") : null }) });
    },
    transformIndexHtml(html) {
      return html.replace('content="width=device-width, initial-scale=1.0"', 'content="width=device-width, initial-scale=1.0, viewport-fit=cover"');
    },
  }],
  build: { outDir: fileURLToPath(new URL("../dist/mobile", import.meta.url)), emptyOutDir: true },
});

// The normal Web build substitutes a browser-only runtime. The App uses the
// actual runtime while retaining the shared React/Vite configuration.
config.resolve = { ...config.resolve, alias: [] };
export default config;
