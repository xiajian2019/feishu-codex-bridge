import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isSingleBinaryRuntime } from "./portable-runtime.js";

export type Provider = "gmail" | "qq" | "exmail";
export interface Envelope {
  id: string;
  thread: string;
  sender: string;
  subject: string;
  at: number;
}
export interface MailPage {
  add: Envelope[];
  remove: string[];
  cursor: string;
  more?: boolean;
  reset?: boolean;
}
export interface MailConnection { reference: string; address: string; provider: Provider; folders: string[] }
export type MailRequest =
  | { kind: "claim"; code: string }
  | { kind: "forget"; reference: string }
  | { kind: "sync"; reference: string; cursor: string; known: string[] }
  | { kind: "read"; reference: string; ids: string[] };

export interface MailConnector {
  claim(code: string): Promise<MailConnection>;
  forget(reference: string): Promise<void>;
  sync(reference: string, cursor: string, known: string[]): Promise<MailPage>;
  read(reference: string, ids: string[]): Promise<Record<string, string>>;
}

// The Keychain and the provider sessions live only in the short-lived mail process.
function request<T>(input: MailRequest): Promise<T> {
  const compiled = fileURLToPath(new URL("./personal-mail.js", import.meta.url));
  const args = isSingleBinaryRuntime() ? ["--personal-mail"] : [
    "--no-env-file",
    existsSync(compiled) ? compiled : fileURLToPath(new URL("./personal-mail.ts", import.meta.url)), "--worker",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "ignore"], timeout: 90_000, killSignal: "SIGKILL",
      env: Object.fromEntries(["HOME", "PATH", "TMPDIR", "LANG", "FEISHU_CODEX_BRIDGE_APP_ROOT"]
        .map((name) => [name, process.env[name]])),
    });
    const fail = () => reject(new Error("邮箱连接失败，请检查网络、授权及钥匙串。"));
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      output += s;
      if (output.length > 4_000_000) child.kill("SIGKILL");
    });
    child.once("error", fail);
    child.stdin.on("error", fail);
    child.once("close", (status) => {
      if (status !== 0) return fail();
      try { resolve(JSON.parse(output)); } catch { fail(); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export const mailConnector: MailConnector = {
  claim: code => request({ kind: "claim", code }),
  forget: reference => request({ kind: "forget", reference }),
  sync: (reference, cursor, known) => request({ kind: "sync", reference, cursor, known }),
  read: (reference, ids) => request({ kind: "read", reference, ids }),
};
