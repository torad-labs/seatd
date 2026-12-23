import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { PLAIN_LOOK, PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { recoverCommand } from "./lifecycle.handler.ts";

/**
 * `recover` against a real client over a real unix socket. Only the daemon is a stand-in, a few lines that
 * answer the handshake and the recover verb with the lists the scenario gives. Integration tests run side
 * by side, so every run starts its own daemon on its own socket and ends it itself.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

/** What `recover` exits with when any seat failed, or the reply could not be read. */
const RECOVER_FAILED_EXIT = 4;

/** What the progress line's clearing draws, and the word `events` holds where the first line of the verdict came. */
const CLEAR_LINE = "\r\u001b[2K";
const VERDICT = "the verdict";

/**
 * Runs `recover` against a daemon that answers it with `recovered`. Given `events`, standard error is a terminal the
 * progress line is drawn on, and every draw on it, and the first line of the verdict, are added there in order.
 */
async function runRecover(
  recovered: JsonValue,
  isJson: boolean,
  events?: string[],
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const daemon = startDaemon(
    { ok: true, result: recovered },
    { verb: "recover", capabilities: ["fleet-lifecycle"] },
  );
  try {
    const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${opened.error.reason}`);
    }
    const client = opened.value;
    try {
      const out: string[] = [];
      const err: string[] = [];
      const output: Output = {
        out: (line: string): void => {
          if (out.length === 0) {
            events?.push(VERDICT);
          }
          out.push(line);
        },
        err: (line: string): void => {
          err.push(line);
        },
        drawErr: (text: string): Promise<void> => {
          events?.push(text);
          return Promise.resolve();
        },
      };
      let looks = PLAIN_LOOKS;
      if (events !== undefined) {
        looks = { out: PLAIN_LOOK, err: { ...PLAIN_LOOK, isLive: true } };
      }
      const context: CommandContext = {
        client,
        report: { command: "recover", isJson, output, looks },
        environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => "" },
      };
      return { code: await recoverCommand(context), out, err };
    } finally {
      client.close();
    }
  } finally {
    daemon.stop();
  }
}

/**
 * builder-a's wake was sent and builder-b's could not be written. The daemon sends `wakeSent` on every
 * recovered row (15-fleet-commands.md §3.2), so the stand-in does too.
 */
const PARTIAL: JsonValue = {
  recovered: [
    { seat: "builder-a", pid: 4101, wakeSent: true },
    { seat: "builder-b", pid: 4102, wakeSent: false },
  ],
  failed: [{ seat: "builder-c", reason: "launch failed: no such provider" }],
};

describe("recover's exit code", () => {
  test("an empty recovery and a full recovery both succeed without inventing rows", async () => {
    expect(await runRecover({ recovered: [], failed: [] }, false)).toEqual({
      code: 0,
      out: ["✓ nothing to recover"],
      err: [],
    });
    const only = { seat: "builder-a", pid: 4101, wakeSent: true };
    const full = await runRecover({ recovered: [only], failed: [] }, false);
    expect(full.code).toBe(0);
    expect(full.err).toEqual([]);
    expect(full.out.map((line) => line.trimEnd())).toEqual([
      "✓ recovered 1 declared seat",
      "     seat       outcome    detail",
      "  ✓  builder-a  recovered  pid 4101 · wake sent",
    ]);
  });

  test("a recovery where any seat failed lists every seat in one table under a crossed verdict, and exits 4", async () => {
    const run = await runRecover(PARTIAL, false);

    expect(run.code).toBe(RECOVER_FAILED_EXIT);
    expect(run.out.map((line) => line.trimEnd())).toEqual([
      "✗ recovered 2 of 3 declared seats, 1 failed",
      "     seat       outcome    detail",
      "  ✓  builder-a  recovered  pid 4101 · wake sent",
      "  ✓  builder-b  recovered  pid 4102 · wake not sent",
      "  ✗  builder-c  failed     launch failed: no such provider",
    ]);
    expect(run.err).toEqual([]);
    const json = await runRecover(PARTIAL, true);
    expect(json.code).toBe(run.code);
    expect(json.out.map((line) => JSON.parse(line))).toEqual([
      { ok: true, command: "recover", result: PARTIAL },
    ]);
    expect(json.err).toEqual([]);
  });

  test("a recovered row without wakeSent is a reply this build cannot read: nothing is shown as recovered, and it exits 4", async () => {
    const run = await runRecover({ recovered: [{ seat: "builder-a", pid: 4101 }], failed: [] }, true);

    expect(run.code).toBe(RECOVER_FAILED_EXIT);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "recover", error: "PROTOCOL", reason: "reply has no wakeSent" },
    ]);
    expect(run.err).toEqual([]);
  });
});

describe("recover's progress line", () => {
  test("is cleared before the verdict is printed, so the verdict does not land on it", async () => {
    const events: string[] = [];

    await runRecover({ recovered: [], failed: [] }, false, events);

    const verdict = events.indexOf(VERDICT);
    expect(verdict).toBeGreaterThan(0);
    expect(events[verdict - 1]).toBe(CLEAR_LINE);
  });
});
