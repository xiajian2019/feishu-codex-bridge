import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { resolveBridgeProjectRoot } from "./portable-runtime.js";

const prefix = "/api/local-demos/llada-live";
const runtime = resolve(process.env.FEISHU_CODEX_LLADA_RUNTIME?.trim() || join(homedir(), "models", "LLaDA3.0-Live-runtime"));
const weights = resolve(process.env.FEISHU_CODEX_LLADA_WEIGHTS?.trim() || join(homedir(), "models", "LLaDA3.0-Live-GGUF"));
const llama = join(runtime, "llama-sparse");
const examples = ["sample", "story", "interrupt", "lookup"];

export const lladaDemo = {
  id: "llada-live",
  prefix,
  title: "LLaDA 语音通话",
  category: "全双工 · 本地推理",
  description: "和 Mac 上的 LLaDA3.0-Live 实时交谈。试着中途插话，也可以免开麦试听。",
  steps: ["开始通话", "随时插话", "听取回答"],
  pinned: true,
  sortOrder: 6,
  openPath: prefix + "/",
  healthPath: prefix + "/api/status",
  hostname: "127.0.0.1",
  port: 18884,
  workingDirectory: runtime,
  startScript: ".venv/bin/python",
  startArgs: [
    "live-pinned/gguf/run.py", "--web", "--port", "18884", "--device", "metal",
    "--model-root", weights, "--profile", "Q4_K_M", "--audio-profile", "original",
    "--talker-profile", "Q5_0", "--context", "32768",
  ],
  startEnv: { HF_HUB_OFFLINE: "1", PYTHONPATH: llama + ":" + join(llama, "gguf-py") },
};

export const lladaStreamPath = prefix + "/api/conversation";
const assets: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/call.css": ["call.css", "text/css; charset=utf-8"],
  "/call.js": ["call.js", "text/javascript; charset=utf-8"],
};

type Call = { upstream: WebSocket; authorized: () => boolean };

// Only this demo's fixed loopback speech service is reachable. No Bridge
// credentials, request headers, arbitrary paths or tool executors go upstream.
export class LladaLiveDemo {
  private readonly server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 32 * 1024 });
  private readonly calls = new Map<WebSocket, Call>();
  private stopped = false;
  private readonly host: string;
  private readonly assetsRoot: string;

  constructor(webRoot: string, port = lladaDemo.port) {
    this.host = "127.0.0.1:" + port;
    const source = join(resolveBridgeProjectRoot(import.meta.url), "web/public/llada-live");
    this.assetsRoot = existsSync(join(source, "index.html")) ? source : join(webRoot, "llada-live");
  }

  async status(): Promise<{ ready: boolean; samples: string[] } | null> {
    try {
      const result = await fetch("http://" + this.host + "/api/status", {
        signal: AbortSignal.timeout(2500), redirect: "error",
      });
      if (!result.ok) return null;
      const data = await result.json() as Record<string, unknown>;
      if (data.frontend !== "LLaDA3 Live · GGUF · Q4_K_M / original / Q5_0"
        || data.automatic_delegation !== false || typeof data.ready !== "boolean") return null;
      return { ready: data.ready, samples: examples.filter(name => existsSync(join(runtime, name + ".wav"))) };
    } catch { return null; }
  }

  async serve(request: IncomingMessage, response: ServerResponse, suffix: string): Promise<void> {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    if (!suffix) { response.writeHead(302, { Location: prefix + "/" }).end(); return; }
    if (suffix === "/api/status") {
      const status = await this.status();
      // A busy model is already running. Do not ask the catalog to spawn a second copy.
      response.writeHead(status ? 200 : 503, { "Content-Type": "application/json" });
      response.end(JSON.stringify(status ?? { error: "请从 Demo 列表启动语音模型。" }));
      return;
    }
    let asset: [string, string] | undefined;
    if (suffix === "/capture.js") {
      // Reuse the exact resampler shipped with the installed inference code.
      asset = [join(runtime, "live-pinned/web/static/audio-worklet.js"), "text/javascript; charset=utf-8"];
    } else if (examples.some(name => suffix === "/" + name + ".wav")) {
      asset = [join(runtime, suffix.slice(1)), "audio/wav"];
    } else if (Object.hasOwn(assets, suffix)) {
      const [name, mime] = assets[suffix];
      asset = [join(this.assetsRoot, name), mime];
    }
    if (!asset) { response.writeHead(404).end(); return; }
    const data = await readFile(asset[0]).catch(() => null);
    if (!data) { response.writeHead(404).end(); return; }
    if (suffix === "/") {
      response.setHeader("Permissions-Policy", "microphone=(self), camera=()");
      response.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    }
    response.writeHead(200, { "Content-Type": asset[1], "Content-Length": data.byteLength });
    response.end(request.method === "HEAD" ? undefined : data);
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, authorized: () => boolean): void {
    this.server.handleUpgrade(request, socket, head, (client) => {
      client.on("error", () => client.terminate());
      void this.connect(client, authorized).catch(() => client.close(1011, "Model unavailable"));
    });
  }

  private async connect(client: WebSocket, authorized: () => boolean): Promise<void> {
    const status = await this.status();
    if (this.stopped) { client.terminate(); return; }
    if (client.readyState !== WebSocket.OPEN) return;
    if (!authorized()) { client.close(1008, "Authorization expired"); return; }
    if (!status?.ready) { client.close(status ? 1013 : 1011, "Model unavailable"); return; }
    const upstream = new WebSocket("ws://" + this.host + "/api/conversation", {
      headers: { Origin: "http://" + this.host }, perMessageDeflate: false, handshakeTimeout: 5000, maxPayload: 131072,
    });
    this.calls.set(client, { upstream, authorized });
    const timeout = setTimeout(() => client.close(1001, "Stream idle"), 20_000);
    timeout.unref?.();
    const send = (target: WebSocket, data: RawData, binary: boolean): void => {
      if (!authorized()) { client.close(1008, "Authorization expired"); return; }
      if (target.readyState !== WebSocket.OPEN || target.bufferedAmount > 512 * 1024) {
        client.close(1013, "Connection too slow"); return;
      }
      target.send(data, { binary });
    };
    upstream.on("open", () => {
      if (client.readyState !== WebSocket.OPEN || !authorized()) { upstream.terminate(); return; }
      upstream.send(JSON.stringify({ type: "start", chunk_ms: 400, delegation_mode: "preview" }));
    });
    upstream.on("message", (data, binary) => send(client, data, binary));
    client.on("message", (data, binary) => {
      if (!binary) {
        let type: unknown;
        try { type = JSON.parse(data.toString()).type; } catch { /* rejected below */ }
        if (type !== "playback" && type !== "interrupt" && type !== "stop") {
          client.close(1008, "Unsupported control"); return;
        }
      } else {
        // Live accepts either one zero byte for silence or 400 ms of mono float32.
        const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
        if (bytes.length !== 25_600 && !(bytes.length === 1 && bytes[0] === 0)) {
          client.close(1008, "Invalid audio frame"); return;
        }
        timeout.refresh();
      }
      send(upstream, data, binary);
    });
    client.on("close", () => {
      clearTimeout(timeout);
      this.calls.delete(client);
      upstream.terminate();
    });
    upstream.on("error", () => client.close(1011, "Model unavailable"));
    upstream.on("close", () => client.close());
  }

  revalidateClients(): void {
    for (const [client, call] of this.calls) {
      if (!call.authorized()) { client.close(1008, "Authorization expired"); call.upstream.terminate(); }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const [client, call] of this.calls) { client.terminate(); call.upstream.terminate(); }
    this.calls.clear();
    this.server.close();
  }
}
