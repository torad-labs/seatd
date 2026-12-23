import { expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { terminalToolsCommand } from "./terminal-tools.handler.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const LAUNCHED: JsonObject = {
  ok: true,
  result: { seat: "plain", pid: 1234, token: TOKEN, outputLog: "/tmp/plain.log" },
};
/** What a daemon of this release advertises for launches. */
const CURRENT = ["spawn-options", "spawn-grid", "spawn-detached", "bounded-output-log"];

/** The older daemon accepts spawn but does not advertise optional spawn semantics. */
async function olderDaemon(
  name: "spawn" | "respawn" | "logOutput",
  request: JsonObject,
  capabilities: readonly string[],
): Promise<{ code: number; received: JsonObject[]; replies: unknown[] }> {
  const received: JsonObject[] = [];
  const daemon = startDaemon(
    (sent: JsonObject) => {
      received.push(sent);
      return LAUNCHED;
    },
    { verb: name, capabilities },
  );
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(opened.error.reason);
    }
    const client = opened.value;
    try {
      const out: string[] = [];
      const output: Output = {
        out: (line: string): void => {
          out.push(line);
        },
        err: (line: string): never => {
          throw new Error(line);
        },
      };
      const context: CommandContext = {
        client,
        report: { command: name, isJson: true, output, looks: PLAIN_LOOKS },
        environment: {
          env: {},
          cwd: "/",
          isStdinTty: false,
          output,
          readStdin: async (): Promise<string> => JSON.stringify(request),
        },
      };
      const code = await terminalToolsCommand({ name }, context);
      return { code, received, replies: out.map((line) => JSON.parse(line)) };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

function refusal(command: string, reason: string): Awaited<ReturnType<typeof olderDaemon>> {
  return {
    code: EXIT_CODE.refused,
    received: [],
    replies: [{ ok: false, command, error: "MALFORMED", reason }],
  };
}

test("retention, logging and unsetting environment each require spawn-options before detaching", async () => {
  for (const option of [
    { remainOnExit: true },
    { outputLog: "/tmp/plain.log" },
    { unsetEnv: ["CLAUDE_CONFIG_DIR"] },
  ]) {
    const result = await olderDaemon("spawn", { seat: "plain", provider: "/bin/sh", ...option }, []);
    expect(result).toEqual(
      refusal("spawn", "the daemon does not advertise spawn-options; the launch was not sent"),
    );
  }
});

test("byte limits must be honored before any grid, and a grid before the launch itself", async () => {
  const reason = "the daemon does not advertise bounded-output-log; the operation was not sent";
  const capabilities = ["fleet-status", "seat-info", "styled-screen", "spawn-options", "output-log"];
  const path = "/tmp/plain.log";
  const log = await olderDaemon("logOutput", { seat: "plain", path, maxBytes: 1 }, capabilities);
  expect(log).toEqual(refusal("logOutput", reason));
  for (const name of ["spawn", "respawn"] as const) {
    const grid = { seat: "plain", provider: "/bin/sh", cols: 200, rows: 50 };
    const launch = { ...grid, outputLog: path, outputLogMaxBytes: 1 };
    expect(await olderDaemon(name, launch, capabilities)).toEqual(refusal(name, reason));
    expect(await olderDaemon(name, grid, ["spawn-options"])).toEqual(
      refusal(name, "the daemon does not advertise spawn-grid; the operation was not sent"),
    );
  }
});

test("a terminal launch is refused unless it can outlive its caller and is sent detached when it can", async () => {
  const cases: readonly { readonly name: "spawn" | "respawn"; readonly args: JsonObject }[] = [
    { name: "spawn", args: { seat: "plain", provider: "/bin/sh" } },
    { name: "respawn", args: { seat: "plain", argv: ["/bin/sh"] } },
  ];
  for (const { name, args } of cases) {
    expect(await olderDaemon(name, args, ["spawn-options", "spawn-grid"])).toEqual(
      refusal(name, "the daemon does not advertise spawn-detached; the launch was not sent"),
    );
    const result = await olderDaemon(name, args, CURRENT);
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(result.received.map((request) => request.args)).toEqual([{ ...args, detached: true }]);
    expect(JSON.stringify(result.replies)).not.toContain(TOKEN);
  }
});

test("a grouped launch waits for support for both placement and work label", async () => {
  const launch = { seat: "plain", provider: "/bin/sh" };
  const group = { group: "space" };
  const limits = { limits: { memoryMax: "2G" } };
  const missingGroup = refusal("spawn", "the daemon does not advertise seat-groups; the launch was not sent");
  expect(await olderDaemon("spawn", { ...launch, ...group }, CURRENT)).toEqual(missingGroup);
  expect(await olderDaemon("spawn", { ...launch, ...limits }, CURRENT)).toEqual(missingGroup);
  const grouped = { ...launch, ...group, ...limits, work: "fix" };
  const capable = [...CURRENT, "seat-groups"];
  expect(await olderDaemon("spawn", grouped, capable)).toEqual(
    refusal("spawn", "the daemon does not advertise work-label; the launch was not sent"),
  );
  const result = await olderDaemon("spawn", grouped, [...capable, "work-label"]);
  expect(result.code).toBe(EXIT_CODE.ok);
  expect(result.received[0]?.args).toEqual({ ...grouped, detached: true });
});

test("a daemon without seat-classification never receives kind, ephemeral, or tags", async () => {
  for (const classification of [{ kind: "worker" }, { ephemeral: true }, { tags: { run: "r-1" } }]) {
    const result = await olderDaemon(
      "spawn",
      { seat: "plain", provider: "/bin/sh", ...classification },
      CURRENT,
    );
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.replies[0]).toMatchObject({
      ok: false,
      error: "MALFORMED",
      reason: "the daemon does not advertise seat-classification; the launch was not sent",
    });
    expect(result.received).toEqual([]);
  }
  const classified = {
    seat: "plain",
    provider: "/bin/sh",
    kind: "worker",
    ephemeral: true,
    tags: { run: "r-1" },
  };
  const result = await olderDaemon("spawn", classified, [...CURRENT, "seat-classification"]);
  expect(result.code).toBe(0);
  expect(result.received[0]?.args).toMatchObject(classified);
});
