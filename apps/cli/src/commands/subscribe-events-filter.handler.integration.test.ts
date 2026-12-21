import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
} from "@seatd/protocol/subscribe-events-filter";
import { SUBSCRIBE_EVENTS_CAPABILITY } from "@seatd/protocol/verb-subscribe-events";
import type { OutWrite } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";

/*
 * `seatd subscribe --all|--group` with `--events`, `--requester` and `--assessed`, against a daemon on a socket that
 * answers as a daemon of either kind would: one that lists the capability and names what it applies in its
 * acknowledgement, and an older one that lists only `subscribe-events` and would ignore the field.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const REFUSED_EXIT = 4;
const USAGE_EXIT = 2;

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-sub-filter-cli.XXXXXX"]);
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

/** Answers the hello, records each request, and acknowledges a subscription as a daemon that applies the filter. */
function answer(socket: Bun.Socket<undefined>, request: JsonObject, daemon: FakeDaemon): void {
  if (typeof request.token === "string") {
    sendFrame(socket, {
      ok: true,
      result: { authenticated: true, protocolVersion: 1, capabilities: [...daemon.capabilities] },
    });
    return;
  }
  daemon.requests.push(request);
  if (request.verb === "subscribeEvents" && isJsonObjectValue(request.args)) {
    sendFrame(socket, { ok: true, result: { subscribed: true, ...request.args } });
    socket.end();
  }
}

interface FakeDaemon {
  readonly capabilities: readonly string[];
  readonly requests: JsonObject[];
}

async function subscribeAgainst(
  capabilities: readonly string[],
  args: readonly string[],
): Promise<{
  readonly code: number;
  readonly out: readonly string[];
  readonly requests: readonly JsonObject[];
}> {
  const root = makeRoot();
  const daemon: FakeDaemon = { capabilities, requests: [] };
  const decoder = new FrameDecoder();
  const server = Bun.listen({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answer(socket, frame.payload, daemon);
          }
        }
      },
    },
  });
  const out: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["subscribe", ...args, "--json", "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): void => {
            out.push(line);
          },
          err: (): void => undefined,
          writeOut: (line: string): Promise<OutWrite> => {
            out.push(line);
            return Promise.resolve("written");
          },
        },
        readStdin: (): Promise<string> => Promise.resolve(""),
      },
    });
    return { code, out, requests: daemon.requests };
  } finally {
    server.stop(true);
    Bun.spawnSync(["rm", "-rf", "--", root]);
  }
}

describe("seatd subscribe --events and --requester", () => {
  test("a daemon that applies filters is sent them, and its acknowledgement names them", async () => {
    const result = await subscribeAgainst(
      [SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_FILTER_CAPABILITY],
      ["--all", "--events", "spawned,exit", "--requester", "seat:lead"],
    );
    expect(result.requests).toEqual([
      { verb: "subscribeEvents", args: { scope: "all", kinds: ["spawned", "exit"], requester: "seat:lead" } },
    ]);
    expect(JSON.parse(result.out[0] ?? "null")).toEqual({
      ok: true,
      command: "subscribe",
      result: { subscribed: true, scope: "all", kinds: ["spawned", "exit"], requester: "seat:lead" },
    });
  });

  test("an older daemon, which would ignore a filter and send everything, is sent nothing and refused", async () => {
    const result = await subscribeAgainst(
      [SUBSCRIBE_EVENTS_CAPABILITY],
      ["--group", "workers", "--events", "exit"],
    );
    expect({ code: result.code, requests: result.requests }).toEqual({ code: REFUSED_EXIT, requests: [] });
    expect(result.out.join("\n")).toContain("subscribe-events-filter");
  });

  test("an older daemon still serves a subscription that names no filter, as it did", async () => {
    const result = await subscribeAgainst([SUBSCRIBE_EVENTS_CAPABILITY], ["--group", "workers"]);
    expect(result.requests).toEqual([
      { verb: "subscribeEvents", args: { scope: "group", group: "workers" } },
    ]);
  });
});

describe("seatd subscribe --assessed", () => {
  test("a daemon that carries the assessed state is sent the ask, and its acknowledgement names it", async () => {
    const result = await subscribeAgainst(
      [SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_FILTER_CAPABILITY, SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY],
      ["--all", "--events", "activity", "--assessed"],
    );
    expect(result.requests).toEqual([
      { verb: "subscribeEvents", args: { scope: "all", kinds: ["activity"], assessed: true } },
    ]);
    expect(JSON.parse(result.out[0] ?? "null")).toEqual({
      ok: true,
      command: "subscribe",
      result: { subscribed: true, scope: "all", kinds: ["activity"], assessed: true },
    });
  });

  test("a daemon that narrows but does not carry the assessed state is sent nothing and refused", async () => {
    const result = await subscribeAgainst(
      [SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_FILTER_CAPABILITY],
      ["--all", "--assessed"],
    );
    expect({ code: result.code, requests: result.requests }).toEqual({ code: REFUSED_EXIT, requests: [] });
    expect(result.out.join("\n")).toContain("subscribe-events-assessed");
  });

  test("a daemon that carries the assessed state but narrows nothing serves an ask for it alone", async () => {
    const result = await subscribeAgainst(
      [SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY],
      ["--all", "--assessed"],
    );
    expect(result.requests).toEqual([{ verb: "subscribeEvents", args: { scope: "all", assessed: true } }]);
  });

  test("a filter on one seat, or a kind the stream does not carry, is a usage error", async () => {
    const capabilities = [SUBSCRIBE_EVENTS_CAPABILITY, SUBSCRIBE_EVENTS_FILTER_CAPABILITY];
    const oneSeat = await subscribeAgainst(capabilities, ["worker-1", "--events", "exit"]);
    const unknownKind = await subscribeAgainst(capabilities, ["--all", "--events", "screen-hash-change"]);
    const repeated = await subscribeAgainst(capabilities, ["--all", "--events", "exit,exit"]);
    const assessedSeat = await subscribeAgainst(capabilities, ["worker-1", "--assessed"]);
    expect([oneSeat.code, unknownKind.code, repeated.code, assessedSeat.code]).toEqual([
      USAGE_EXIT,
      USAGE_EXIT,
      USAGE_EXIT,
      USAGE_EXIT,
    ]);
    expect([
      ...oneSeat.requests,
      ...unknownKind.requests,
      ...repeated.requests,
      ...assessedSeat.requests,
    ]).toEqual([]);
  });
});
