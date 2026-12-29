import { describe, expect, it, mock } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HostProcessList, sameHostProcess } from "../web/src/HostProcesses.js";

const processRow = {
  pid: 56981, parentPid: 1, name: "python3", user: "demo", started: "2026-12-26 12:00:00",
  state: "running", cpuPercent: 153.4, rssBytes: 128 * 1024 ** 2, footprintBytes: 169 * 1024 ** 2,
};

describe("host process list", () => {
  it("renders separate detail and icon-only termination buttons for the same PID", () => {
    const open = mock(() => {});
    const html = renderToStaticMarkup(<HostProcessList rows={[processRow]} useRss={false} onOpen={open} />);
    expect(open).not.toHaveBeenCalled();
    expect(html.match(/<button /g)).toHaveLength(2);
    expect(html).toContain('aria-label="查看 python3（PID 56981）详情，用户 demo，CPU 153.4%，系统内存 169.0 MiB"');
    expect(html).toMatch(/<\/button><button [^>]*aria-label="终止进程 python3（PID 56981）"[^>]*><svg [^>]*stroke="currentColor"[^>]*>.*<\/svg><\/button>/);
    expect(html).not.toContain("128.0 MiB");
  });

  it("keeps RSS distinct and leaves details accessible when the PID or start time prevents termination", () => {
    const rows = [{ ...processRow, pid: 1 }, { ...processRow, started: "" }];
    const html = renderToStaticMarkup(<HostProcessList rows={rows} useRss onOpen={() => {}} />);
    expect(html.match(/RSS 128\.0 MiB/g)).toHaveLength(2);
    expect(html).not.toContain("169.0 MiB");
    expect(html.match(/<button [^>]*class="host-process-terminate"[^>]*disabled/g)).toHaveLength(2);
    expect(html).not.toMatch(/<button [^>]*class="host-process-open"[^>]*disabled/);
  });

  it("requires matching identity across the selected row, latest sample and detail", () => {
    expect(sameHostProcess(processRow, { ...processRow, cpuPercent: 0, started: "2026-12-26T12:00:03" })).toBe(true);
    for (const change of [{ pid: 999 }, { name: "other" }, { user: "root" }, { parentPid: 9 },
      { started: "2026-12-26 12:00:04" }, { started: "" }]) {
      expect(sameHostProcess(processRow, { ...processRow, ...change })).toBe(false);
    }
  });
});
