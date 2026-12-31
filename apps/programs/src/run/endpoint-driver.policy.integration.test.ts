import { expect, test } from "bun:test";
import type { Endpoint } from "@seatd/program/reactions";
import { endpoint, receipt } from "./_recording.ts";
import { declaredReceipt, managedTemplate } from "./endpoint-driver.policy.ts";
import type { Receipt } from "./reactions.policy.ts";

const outcomes = { success: "found", failure: "error", exitCodes: { "1": "absent" } };
const customExitCode = 3;
const crashExitCode = 2;
const actionTimeoutMs = 500;
const command: Endpoint = {
  ...endpoint,
  template: { ...endpoint.template, io: "stdio", adapter: "stdio" },
  outcomes: { index: outcomes },
};

function commandReceipt(code: number, extraFields: Readonly<Record<string, string | boolean>> = {}): Receipt {
  const result = Bun.spawnSync([process.execPath, "-e", `process.exit(${code})`]);
  if (result.exitCode !== code) {
    throw new Error(`Expected command exit ${code}, got ${result.exitCode}`);
  }
  let outcome = "process.failed";
  if (result.success && extraFields.timedOut !== true) {
    outcome = "process.ok";
  }
  return { ...receipt, outcome, fields: { exitCode: result.exitCode, ...extraFields } };
}

test("declared exit codes distinguish a miss from an error without changing the raw receipt", () => {
  const miss = commandReceipt(1);
  expect(declaredReceipt({ endpoint: command }, miss)).toEqual({ ...miss, outcome: "absent" });
  expect(miss).toEqual({ ...receipt, outcome: "process.failed", fields: { exitCode: 1 } });
  expect(declaredReceipt({ endpoint: command }, commandReceipt(crashExitCode)).outcome).toBe("error");
  expect(declaredReceipt({ endpoint: command }, commandReceipt(0)).outcome).toBe("found");
  expect(declaredReceipt({ endpoint }, miss)).toEqual(miss);
});

test("an action keeps its declared outcomes with a dot in its name or its capability's ID before it", () => {
  const dotted: Endpoint = { ...command, actions: ["repo.check"], outcomes: { "repo.check": outcomes } };
  const miss = commandReceipt(1);
  const cases = [
    { spec: { endpoint: dotted }, action: "repo.check" },
    { spec: { endpoint: dotted, capId: "repo" }, action: "repo.check" },
    { spec: { endpoint: dotted, capId: "lab.tool" }, action: "lab.tool.repo.check" },
    { spec: { endpoint: command, capId: "lab.tool" }, action: "lab.tool.index" },
  ];
  for (const { spec, action } of cases) {
    const answered = { ...miss, request: { ...miss.request, action } };
    expect(declaredReceipt(spec, answered).outcome).toBe("absent");
  }
});

test("stdio outcomeField selects declared JSON outcomes on exit 0 or configured exits and ignores crashes", () => {
  const discriminated: Endpoint = {
    ...command,
    timeouts: { index: actionTimeoutMs },
    outcomes: {
      index: {
        success: "found",
        failure: "error",
        outcomeField: "event",
        exitCodes: { "3": "absent" },
      },
    },
  };
  expect(
    declaredReceipt({ endpoint: discriminated }, commandReceipt(0, { event: "retryable" })).outcome,
  ).toBe("retryable");
  expect(
    declaredReceipt({ endpoint: discriminated }, commandReceipt(customExitCode, { event: "custom" })).outcome,
  ).toBe("custom");
  expect(declaredReceipt({ endpoint: discriminated }, commandReceipt(customExitCode)).outcome).toBe("absent");
  expect(
    declaredReceipt({ endpoint: discriminated }, commandReceipt(crashExitCode, { event: "found" })).outcome,
  ).toBe("error");
  expect(
    declaredReceipt({ endpoint: discriminated }, commandReceipt(0, { event: "found", timedOut: true }))
      .outcome,
  ).toBe("error");

  const launched = managedTemplate(discriminated, discriminated.template);
  expect(JSON.parse(launched.adapter)).toEqual({
    kind: "program-stdio",
    actions: ["index"],
    stdio: { index: { timeoutMs: actionTimeoutMs } },
  });
});
