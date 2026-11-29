import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { usageLineOf } from "../cli/usage.policy.ts";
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
    const resized = await run(["resize", "builder-a", "200x60"]);
    expect(resized.code).toBe(EXIT_CODE.ok);
    expect(resized.received).toEqual([{ seat: "builder-a", cols: 200, rows: 60 }]);
    expect(resized.out.join("\n")).toContain("resized builder-a to 200x60");
  });

  test("--json answers {ok, command, result} with the seat and its new size", async () => {
    const resized = await run(["resize", "builder-a", "132x50", "--json"]);
    expect(resized.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(resized.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "resize",
      result: { seat: "builder-a", cols: 132, rows: 50 },
    });
  });

  test("a seat the daemon does not know is exit 3, and a refused size is exit 4", async () => {
    const unknown = await run(["resize", "ghost", "80x24"], {
      ok: false,
      error: "UNKNOWN_SEAT",
      reason: "unknown seat: ghost",
    });
    expect(unknown.code).toBe(EXIT_CODE.unknown);

    const refused = await run(["resize", "builder-a", "5000x24"], {
      ok: false,
      error: "MALFORMED",
      reason: "cols must be between 2 and 1000",
    });
    expect(refused.code).toBe(EXIT_CODE.refused);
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

  test("its help says it changes the seat's terminal for every viewer", () => {
    const [synopsis, summary] = usageLineOf("resize");
    expect(synopsis).toBe("resize <seat> <cols>x<rows>");
    expect(summary).toContain("every viewer");
  });
});
