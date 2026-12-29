import { expect, it } from "bun:test";
import { fileTableDisplay } from "../web/src/HostProcesses.js";

it("warns at the actual 90 percent boundary, including large limits", () => {
  expect(fileTableDisplay({ used: "8999", limit: "10000" })).toMatchObject({ percent: 89.9, warning: false });
  expect(fileTableDisplay({ used: "9000", limit: "10000" })).toMatchObject({ percent: 90, warning: true });
  expect(fileTableDisplay({ used: "9001", limit: "10000" })).toMatchObject({ warning: true });
  expect(fileTableDisplay({ used: "8301034833169298226", limit: "9223372036854775807" })?.warning).toBe(false);
  expect(fileTableDisplay({ used: "8301034833169298227", limit: "9223372036854775807" })?.warning).toBe(true);
  expect(fileTableDisplay(null)).toBeNull();
  expect(fileTableDisplay({ used: "0", limit: "0" })).toBeNull();
});
