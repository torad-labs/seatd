import { expect, test } from "bun:test";
import type { Endpoint } from "@seatd/program/reactions";
import { endpoint, receipt } from "./_recording.ts";
import { declaredReceipt } from "./endpoint-driver.policy.ts";

const command: Endpoint = {
  ...endpoint,
  template: { ...endpoint.template, io: "stdio", adapter: "stdio" },
  outcomes: { index: { success: "found", failure: "error", exitCodes: { "1": "absent" } } },
};

test("declared exit codes distinguish a miss from an error without changing the raw receipt", () => {
  const miss = { ...receipt, outcome: "process.failed", fields: { exitCode: 1 } };
  expect(declaredReceipt(command, miss)).toEqual({ ...miss, outcome: "absent" });
  expect(declaredReceipt(command, { ...miss, fields: { exitCode: 2 } }).outcome).toBe("error");
  expect(
    declaredReceipt(command, { ...receipt, outcome: "process.ok", fields: { exitCode: 0 } }).outcome,
  ).toBe("found");
  expect(declaredReceipt(endpoint, miss)).toEqual(miss);
});
