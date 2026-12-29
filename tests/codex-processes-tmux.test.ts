import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CodexProcessManager } from "../src/codex-processes.js";

const run = promisify(execFile);

describe.skipIf(process.env.BRIDGE_RUN_PROCESS_TMUX_INTEGRATION !== "1")("isolated tmux Codex process", () => {
  it("terminates only the selected fixture process on a private tmux server", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-process-tmux-"));
    const executable = join(root, "codex");
    const source = join(root, "fixture.c");
    writeFileSync(source, "#include <unistd.h>\nint main(void) { sleep(120); return 0; }\n");
    const socket = `bridge-process-${randomBytes(8).toString("hex")}`;
    const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
    delete env.TMUX;
    delete env.TMUX_PANE;
    const command = async (name: string, args: string[]): Promise<string> => {
      const result = await run(name, name === "tmux" ? ["-L", socket, ...args] : args, { env, timeout: 7_000 });
      return result.stdout;
    };
    try {
      await run("cc", [source, "-o", executable], { timeout: 15_000 });
      await command("tmux", ["new-session", "-d", "-s", "bridge-fixture", executable, "120"]);
      await command("tmux", ["new-session", "-d", "-s", "bridge-control", executable, "120"]);
      const manager = new CodexProcessManager({ run: command, platform: "linux" });
      const item = (await manager.list()).processes.find((candidate) => candidate.session?.sessionName === "bridge-fixture");
      if (!item) {
        const paneDetails = await command("tmux", ["list-panes", "-a", "-F", "#{pane_pid}|#{pane_tty}|#{pane_current_command}"]);
        const panePid = paneDetails.split("|", 1)[0]!;
        const processDetails = await command("ps", ["-p", panePid, "-o", "pid=,ppid=,pgid=,tpgid=,tty=,ucomm="]);
        throw new Error(`fixture not found: ${paneDetails.trim()} ${processDetails.trim()}`);
      }
      expect(item).toBeDefined();
      expect(item!.canTerminate).toBe(true);
      expect(await manager.terminate(item!.pid, item!.identity, () => true)).toEqual({ status: "exited" });
      expect((await manager.list()).processes.some((candidate) => candidate.session?.sessionName === "bridge-control")).toBe(true);
    } finally {
      await command("tmux", ["kill-server"]).catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
