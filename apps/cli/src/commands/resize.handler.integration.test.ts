import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { resizeCommand } from "./resize.handler.ts";

/**
 * `seatd resize` against a real client over a real unix socket: what the daemon receives is the canonical
 * arm of the `resize` verb, and what the command answers is the size it was given. Only the daemon is a
 * stand-in, one for each run.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

interface Run {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  /** The arguments of each `resize` the daemon received, in order. */
  readonly received: readonly JsonObject[];
}

/** Parses `argv` as a person would type it and runs the command it names against a daemon that answers `reply`. */
async function run(argv: readonly string[], reply: JsonValue = { ok: true, result: {} }): Promise<Run> {
  const line = parseCommandLine({ argv, cwd: "/" });
  if (line.kind !== "run" || line.command.name !== "resize") {
    throw new Error(`the line is not a resize: ${JSON.stringify(line)}`);
  }
  const { command } = line;
  const received: JsonObject[] = [];
  const daemon = startDaemon(
    (request: JsonObject): JsonValue => {
      if (isJsonObjectValue(request.args)) {
        received.push(request.args);
      }
      return reply;
    },
    { verb: "resize" },
  );
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${opened.error.reason}`);
    }
    const client = opened.value;
    const out: string[] = [];
    const err: string[] = [];
    const output: Output = {
      out: (text: string): void => {
        out.push(text);
      },
      err: (text: string): void => {
        err.push(text);
      },
    };
    const context: CommandContext = {
      client,
      report: { command: "resize", isJson: line.options.isJson, output, looks: PLAIN_LOOKS },
      environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => "" },
    };
    try {
      return { code: await resizeCommand(command, context), out, err, received };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

describe("resize", () => {
  test("asks for the seat's canonical grid, never one viewer's crop, and says the size it asked for", async () => {
    const args = ["resize", "builder-a", "200x60"];
    const size = { seat: "builder-a", cols: 200, rows: 60 };
    const human = await run(args);
    expect(human.code).toBe(EXIT_CODE.ok);
    expect(human.received).toEqual([size]);
    expect(human.out).toEqual(["✓ resized builder-a to 200x60"]);
    expect(human.err).toEqual([]);
    const wire = await run([...args, "--json"]);
    expect(wire.code).toBe(human.code);
    expect(wire.received).toEqual(human.received);
    expect(wire.out.map((line) => JSON.parse(line))).toEqual([{ ok: true, command: "resize", result: size }]);
    expect(wire.err).toEqual([]);
  });

  test("a size outside the daemon bounds is refused by the daemon, not the parser", async () => {
    const refused = await run(["resize", "builder-a", "5000x24"], {
      ok: false,
      error: "MALFORMED",
      reason: "cols must be between 2 and 1000",
    });
    expect(refused.code).toBe(EXIT_CODE.refused);
    expect(refused.out).toEqual([]);
    expect(refused.err[0]).toContain("cols must be between 2 and 1000");
    expect(refused.err[1]).toBe("  MALFORMED · exit 4");
    expect(refused.received).toEqual([{ seat: "builder-a", cols: 5000, rows: 24 }]);
  });
});

describe("resize's command line", () => {
  test("a size that is not <cols>x<rows> in whole numbers is a usage failure and nothing is sent", () => {
    for (const size of [
      "80",
      "80x",
      "x24",
      "0x24",
      "80x0",
      "80x24x1",
      "eightyx24",
      "80.5x24",
      "-80x24",
      "80 x 24",
    ]) {
      expect(parseCommandLine({ argv: ["resize", "builder-a", size], cwd: "/" })).toMatchObject({
        kind: "usage",
        command: "resize",
      });
    }
    expect(parseCommandLine({ argv: ["resize", "builder-a"], cwd: "/" })).toMatchObject({
      kind: "usage",
      command: "resize",
    });
  });
});
