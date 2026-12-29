import { expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { terminalToolsCommand } from "./terminal-tools.handler.ts";

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const LAUNCHED: JsonObject = {
  ok: true,
  result: { seat: "plain", pid: 1234, token: TOKEN, outputLog: "/tmp/plain.log" },
};

/** Runs the launch command against a daemon that takes every launch and advertises only `capabilities`. */
async function launchOn(
  name: "spawn" | "respawn",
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

test("a terminal launch is sent detached, so it outlives its caller, and its token is never printed", async () => {
  const cases: readonly { readonly name: "spawn" | "respawn"; readonly args: JsonObject }[] = [
    { name: "spawn", args: { seat: "plain", provider: "/bin/sh" } },
    { name: "respawn", args: { seat: "plain", argv: ["/bin/sh"] } },
  ];
  for (const { name, args } of cases) {
    const result = await launchOn(name, args, []);
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(result.received.map((request) => request.args)).toEqual([{ ...args, detached: true }]);
    expect(JSON.stringify(result.replies)).not.toContain(TOKEN);
  }
});

test("a grouped launch is sent with the placement, limits and work label it was given", async () => {
  const grouped = {
    seat: "plain",
    provider: "/bin/sh",
    group: "space",
    limits: { memoryMax: "2G" },
    work: "fix",
  };
  const result = await launchOn("spawn", grouped, []);
  expect(result.code).toBe(EXIT_CODE.ok);
  expect(result.received[0]?.args).toEqual({ ...grouped, detached: true });
});

test("a daemon without seat-classification never receives kind, ephemeral, or tags", async () => {
  for (const classification of [{ kind: "worker" }, { ephemeral: true }, { tags: { run: "r-1" } }]) {
    const result = await launchOn("spawn", { seat: "plain", provider: "/bin/sh", ...classification }, []);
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
  const result = await launchOn("spawn", classified, ["seat-classification"]);
  expect(result.code).toBe(0);
  expect(result.received[0]?.args).toMatchObject(classified);
});
