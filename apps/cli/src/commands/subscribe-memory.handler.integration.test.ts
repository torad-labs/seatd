import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MEMORY_WAIT_CAPABILITY } from "@seatd/protocol/verb-memory-wait";
import { runSeatd } from "../cli/seatd-run.service.ts";

/**
 * `seatd subscribe --memory-below` against what a real daemon does not do on cue: hold a round to its deadline with
 * nothing crossed, go away, answer without holding, or be too old to offer the watch. The daemon is a stand-in on a real unix socket, which answers each
 * `waitMemory` with the next reply it was given and hangs up when there is none left. The watch itself runs against a
 * real daemon in `apps/feature-daemon/e2e/memory-watch.e2e.test.ts`.
 */

/** A seat or host token is 64 hex digits long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const EXIT_REFUSED = 4;
const NOT_LOW = { met: false, availableBytes: 21_474_836_480, totalBytes: 68_719_476_736 };
const LOW = { met: true, availableBytes: 14_992_540_672, totalBytes: 68_719_476_736 };

interface StandIn {
  readonly capabilities: readonly string[];
  /** The `waitMemory` results, in the order they are asked for. */
  readonly answers: readonly JsonValue[];
}

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-subscribe-memory.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

function startStandIn(root: string, standIn: StandIn): { stop(): void } {
  const decoder = new FrameDecoder();
  const answers = [...standIn.answers];
  const hello = {
    authenticated: true,
    protocolVersion: 1,
    capabilities: [...standIn.capabilities],
    writeEnc: ["latin1", "base64"],
  };
  const answer = (socket: Bun.Socket<undefined>, request: JsonObject): void => {
    if (typeof request.token === "string") {
      sendFrame(socket, { ok: true, result: hello });
      return;
    }
    const result = answers.shift();
    if (result === undefined) {
      socket.end();
      return;
    }
    sendFrame(socket, { ok: true, result });
  };
  const server = Bun.listen({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answer(socket, frame.payload);
          }
        }
      },
    },
  });
  return { stop: (): void => server.stop(true) };
}

/** Runs `seatd subscribe` with `flags` through the stand-in, and gives the lines it printed. */
async function linesThrough(
  standIn: StandIn,
  flags: readonly string[],
): Promise<{ code: number; lines: readonly string[] }> {
  const root = makeRoot();
  const daemon = startStandIn(root, standIn);
  const lines: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["subscribe", ...flags, "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            lines.push(line);
          },
          err: (): void => undefined,
        },
        readStdin: async () => "",
      },
    });
    return { code, lines };
  } finally {
    daemon.stop();
    Bun.spawnSync(["rm", "-rf", "--", root]);
  }
}

async function watchThrough(standIn: StandIn): Promise<{ code: number; out: readonly unknown[] }> {
  const { code, lines } = await linesThrough(standIn, ["--memory-below", "14G", "--json"]);
  return { code, out: lines.map((line): unknown => JSON.parse(line)) };
}

test("a line a person reads never denies its own crossing, however its sizes round", async () => {
  // 1.5G in bytes less one, then a hundredth of a gibibyte over the recovery level, 1.65G.
  const justBelow = { ...LOW, availableBytes: 1_610_612_735, waited: false };
  const justRecovered = { ...LOW, availableBytes: 1_782_411_427, waited: true };
  const run = await linesThrough(
    { capabilities: [MEMORY_WAIT_CAPABILITY], answers: [justBelow, justRecovered] },
    ["--memory-below", "1.5G"],
  );
  expect(run.lines.slice(1)).toEqual([
    "memory-low available=1.4G below=1.5G",
    "memory-recovered available=1.7G recovered=1.7G",
  ]);
});

test("a round that ends with nothing crossed prints nothing, and the watch asks again until memory is low", async () => {
  const quietRound = { ...NOT_LOW, waited: true };
  const run = await watchThrough({
    capabilities: [MEMORY_WAIT_CAPABILITY],
    answers: [{ ...NOT_LOW, waited: false }, quietRound, quietRound, { ...LOW, waited: true }],
  });
  expect(run.out).toMatchObject([
    { ok: true, result: { subscribed: true, scope: "memory" } },
    { event: "memory-low", availableBytes: LOW.availableBytes },
    { ok: false, reason: expect.stringContaining("the events of host memory stopped") },
  ]);
});

describe("seatd subscribe --memory-below, a daemon that cannot serve it", () => {
  test("a daemon older than the watch is said not to offer it, before anything is asked of it", async () => {
    const run = await watchThrough({ capabilities: [], answers: [] });
    expect(run).toEqual({
      code: EXIT_REFUSED,
      out: [
        {
          ok: false,
          command: "subscribe",
          error: "BACKEND_DENIED",
          reason: "daemon does not offer memory-wait",
        },
      ],
    });
  });

  test("a daemon that goes away ends the watch with a failure, so a caller never takes silence for enough memory", async () => {
    const run = await watchThrough({
      capabilities: [MEMORY_WAIT_CAPABILITY],
      answers: [{ ...NOT_LOW, waited: false }],
    });
    expect(run.code).toBe(EXIT_REFUSED);
    expect(run.out).toMatchObject([
      { ok: true, result: { subscribed: true, scope: "memory" } },
      { ok: false, reason: expect.stringContaining("the events of host memory stopped") },
    ]);
  });

  test("a daemon that answers not low without holding the caller is reported, not asked again without end", async () => {
    const run = await watchThrough({
      capabilities: [MEMORY_WAIT_CAPABILITY],
      answers: [
        { ...NOT_LOW, waited: false },
        { ...NOT_LOW, waited: false },
        { ...NOT_LOW, waited: false },
      ],
    });
    expect(run.code).toBe(EXIT_REFUSED);
    expect(run.out).toMatchObject([
      { ok: true },
      { ok: false, error: "PROTOCOL", reason: "the daemon did not hold waitMemory" },
    ]);
  });
});
