import { expect, test } from "bun:test";
import type { Endpoint } from "@seatd/program/reactions";
import { endpoint, receipt } from "./_recording.ts";
import { declaredReceipt } from "./endpoint-driver.policy.ts";
import type { Receipt } from "./reactions.policy.ts";

const command: Endpoint = {
  ...endpoint,
  template: { ...endpoint.template, io: "stdio", adapter: "stdio" },
  outcomes: { index: { success: "found", failure: "error", exitCodes: { "1": "absent" } } },
};

function commandReceipt(code: number): Receipt {
  const result = Bun.spawnSync([process.execPath, "-e", `process.exit(${code})`]);
  if (result.exitCode !== code) {
    throw new Error(`Expected command exit ${code}, got ${result.exitCode}`);
  }
  let outcome = "process.failed";
  if (result.success) {
    outcome = "process.ok";
  }
  return { ...receipt, outcome, fields: { exitCode: result.exitCode } };
}

test("declared exit codes distinguish a miss from an error without changing the raw receipt", () => {
  const miss = commandReceipt(1);
  expect(declaredReceipt(command, miss)).toEqual({ ...miss, outcome: "absent" });
  expect(miss).toEqual({ ...receipt, outcome: "process.failed", fields: { exitCode: 1 } });
  expect(declaredReceipt(command, commandReceipt(2)).outcome).toBe("error");
  expect(declaredReceipt(command, commandReceipt(0)).outcome).toBe("found");
  expect(declaredReceipt(endpoint, miss)).toEqual(miss);
});
