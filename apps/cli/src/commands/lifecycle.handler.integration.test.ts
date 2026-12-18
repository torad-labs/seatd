import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { PLAIN_LOOK, PLAIN_LOOKS } from "../style/look.policy.ts";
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

/** The radix that writes a random number as letters and digits, for a socket's name. */
const BASE_36 = 36;

const HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["fleet-lifecycle"],
    writeEnc: ["latin1", "base64"],
  },
};

/** A daemon whose recover answers with these lists. */
function startDaemon(recovered: JsonValue): { readonly socketPath: string; stop(): void } {
  const socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-lifecycle-${Math.random().toString(BASE_36).slice(2)}.sock`;
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        const reply = (payload: JsonValue): void => {
          const encoded = encodeFrame(payload);
          if (encoded.ok) {
            socket.write(encoded.value);
          }
        };
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            const request = frame.payload;
            if (typeof request.token === "string") {
              reply(HELLO);
            } else if (request.verb === "recover") {
              reply({ ok: true, result: recovered });
            }
          }
        }
      },
    },
  });
  return { socketPath, stop: () => server.stop(true) };
}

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
  const daemon = startDaemon(recovered);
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
  test("every declared seat recovered exits 0", async () => {
    const run = await runRecover(
      { recovered: [{ seat: "builder-a", pid: 4101, wakeSent: true }], failed: [] },
      false,
    );

    expect(run.code).toBe(0);
    expect(run.out[0]).toBe("✓ recovered 1 declared seat");
    expect(run.out.join("\n")).toContain("✓  builder-a  recovered  pid 4101 · wake sent");
    expect(run.err).toEqual([]);
  });

  test("nothing to recover exits 0", async () => {
    const run = await runRecover({ recovered: [], failed: [] }, false);

    expect(run.code).toBe(0);
    expect(run.out).toEqual(["✓ nothing to recover"]);
    expect(run.err).toEqual([]);
  });
});

describe("recover's exit code when a seat failed", () => {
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
  });

  test("under --json a partial recovery is the verb's result with its failed rows and each seat's wakeSent, and exits 4", async () => {
    const run = await runRecover(PARTIAL, true);

    expect(run.code).toBe(RECOVER_FAILED_EXIT);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "recover",
        result: {
          recovered: [
            { seat: "builder-a", pid: 4101, wakeSent: true },
            { seat: "builder-b", pid: 4102, wakeSent: false },
          ],
          failed: [{ seat: "builder-c", reason: "launch failed: no such provider" }],
        },
      },
    ]);
    expect(run.err).toEqual([]);
  });

  test("a recovered row without wakeSent is a reply this build cannot read: nothing is shown as recovered, and it exits 4", async () => {
    const run = await runRecover({ recovered: [{ seat: "builder-a", pid: 4101 }], failed: [] }, true);

    expect(run.code).toBe(RECOVER_FAILED_EXIT);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "recover", error: "PROTOCOL", reason: "reply has no wakeSent" },
    ]);
    expect(run.err).toEqual([]);
  });

  test("a recovery where every seat failed exits 4", async () => {
    const run = await runRecover(
      { recovered: [], failed: [{ seat: "builder-c", reason: "corrupt" }] },
      false,
    );

    expect(run.code).toBe(RECOVER_FAILED_EXIT);
    expect(run.out.join("\n")).toContain("✗  builder-c  failed   corrupt");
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
