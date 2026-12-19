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
  capabilities?: readonly string[],
  received: JsonObject[] = [],
): Promise<{ code: number; out: string[] }> {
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
      return { code: await terminalToolsCommand({ name }, context), out };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

test("an older daemon never receives a launch whose retention, logging or environment semantics it would ignore", async () => {
  for (const option of [
    { remainOnExit: true },
    { outputLog: "/tmp/plain.log" },
    { unsetEnv: ["CLAUDE_CONFIG_DIR"] },
  ]) {
    const result = await olderDaemon("spawn", { seat: "plain", provider: "/bin/sh", ...option });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      error: "MALFORMED",
      reason: "the daemon does not advertise spawn-options; the launch was not sent",
    });
  }
});

test("an older spawn-options daemon never receives a diagnostic byte limit it would silently ignore", async () => {
  const capabilities = ["fleet-status", "seat-info", "styled-screen", "spawn-options", "output-log"];
  const cases: readonly { readonly name: "spawn" | "respawn" | "logOutput"; readonly args: JsonObject }[] = [
    {
      name: "spawn",
      args: { seat: "plain", provider: "/bin/sh", outputLog: "/tmp/plain.log", outputLogMaxBytes: 1 },
    },
    { name: "respawn", args: { seat: "plain", outputLog: "/tmp/plain.log", outputLogMaxBytes: 1 } },
    { name: "logOutput", args: { seat: "plain", path: "/tmp/plain.log", maxBytes: 1 } },
  ];
  for (const entry of cases) {
    const result = await olderDaemon(entry.name, entry.args, capabilities);
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      reason: "the daemon does not advertise bounded-output-log; the operation was not sent",
    });
  }
});

test("an older spawn-options daemon never receives an initial grid it would ignore", async () => {
  for (const name of ["spawn", "respawn"] as const) {
    const result = await olderDaemon(name, { seat: "plain", provider: "/bin/sh", cols: 200, rows: 50 }, [
      "spawn-options",
    ]);
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      reason: "the daemon does not advertise spawn-grid; the operation was not sent",
    });
  }
});

test("every launch the command sends is detached, so the terminal outlives the command that started it", async () => {
  const cases: readonly { readonly name: "spawn" | "respawn"; readonly args: JsonObject }[] = [
    { name: "spawn", args: { seat: "plain", provider: "/bin/sh" } },
    { name: "respawn", args: { seat: "plain", argv: ["/bin/sh"] } },
  ];
  for (const entry of cases) {
    const received: JsonObject[] = [];
    const result = await olderDaemon(entry.name, entry.args, CURRENT, received);
    expect(result.code).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]?.args).toMatchObject({ ...entry.args, detached: true });
  }
});

test("a daemon that cannot keep a terminal past its caller's connection never receives a launch", async () => {
  // The command exits right after its call, so a launch to such a daemon would be ended the moment it returned.
  for (const name of ["spawn", "respawn"] as const) {
    const received: JsonObject[] = [];
    const result = await olderDaemon(
      name,
      { seat: "plain", provider: "/bin/sh", argv: ["/bin/sh"] },
      ["spawn-options", "spawn-grid"],
      received,
    );
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(received).toEqual([]);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      reason: "the daemon does not advertise spawn-detached; the launch was not sent",
    });
  }
});

test("a daemon without seat groups never receives a spawn whose group or caps it would ignore", async () => {
  for (const placement of [{ group: "space" }, { limits: { memoryMax: "2G" } }]) {
    const received: JsonObject[] = [];
    const result = await olderDaemon(
      "spawn",
      { seat: "plain", provider: "/bin/sh", ...placement },
      CURRENT,
      received,
    );
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      error: "MALFORMED",
      reason: "the daemon does not advertise seat-groups; the launch was not sent",
    });
    expect(received).toEqual([]);
  }
  const received: JsonObject[] = [];
  const grouped = { seat: "plain", provider: "/bin/sh", group: "space", limits: { memoryMax: "2G" } };
  const result = await olderDaemon("spawn", grouped, [...CURRENT, "seat-groups"], received);
  expect(result.code).toBe(0);
  expect(received[0]?.args).toMatchObject(grouped);
});

test("a daemon without seat-classification never receives kind, ephemeral, or tags", async () => {
  for (const classification of [{ kind: "worker" }, { ephemeral: true }, { tags: { run: "r-1" } }]) {
    const received: JsonObject[] = [];
    const result = await olderDaemon(
      "spawn",
      { seat: "plain", provider: "/bin/sh", ...classification },
      CURRENT,
      received,
    );
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({
      ok: false,
      error: "MALFORMED",
      reason: "the daemon does not advertise seat-classification; the launch was not sent",
    });
    expect(received).toEqual([]);
  }
  const received: JsonObject[] = [];
  const classified = {
    seat: "plain",
    provider: "/bin/sh",
    kind: "worker",
    ephemeral: true,
    tags: { run: "r-1" },
  };
  const result = await olderDaemon("spawn", classified, [...CURRENT, "seat-classification"], received);
  expect(result.code).toBe(0);
  expect(received[0]?.args).toMatchObject(classified);
});
