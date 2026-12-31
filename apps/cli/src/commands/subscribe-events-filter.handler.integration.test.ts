import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
} from "@seatd/protocol/subscribe-events-filter";
import { SUBSCRIBE_EVENTS_CAPABILITY } from "@seatd/protocol/verb-subscribe-events";
import { SUBSCRIBE_FILTER_CAPABILITY } from "@seatd/protocol/verbs-streams";
import type { OutWrite } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { makeRoot, removeRoot } from "./_pipe-control-cli.ts";

/*
 * `seatd subscribe --all|--group` with `--events`, `--requester` and `--assessed`, against a daemon on a socket that
 * answers as a daemon of either kind would: one that lists the capability and names what it applies in its
 * acknowledgement, and an older one that lists only `subscribe-events` and would ignore the field.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const REFUSED_EXIT = 4;
const USAGE_EXIT = 2;

/** Acknowledges a subscription as a daemon that applies the filter: with everything it was asked for. */
function acknowledged(request: JsonObject): JsonValue {
  if (!isJsonObjectValue(request.args)) {
    throw new Error(`subscribeEvents came without arguments: ${JSON.stringify(request)}`);
  }
  return { ok: true, result: { subscribed: true, ...request.args } };
}

async function subscribeAgainst(
  capabilities: readonly string[],
  args: readonly string[],
  expectedVerb: "subscribe" | "subscribeEvents" = "subscribeEvents",
): Promise<{
  readonly code: number;
  readonly out: readonly string[];
  readonly requests: readonly JsonObject[];
}> {
  const root = makeRoot();
  const requests: JsonObject[] = [];
  const daemon = startDaemon(
    (request: JsonObject): JsonValue => {
      requests.push(request);
      return acknowledged(request);
    },
    { verb: expectedVerb, root, capabilities, shouldCloseAfterReply: true },
  );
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
    return { code, out, requests };
  } finally {
    daemon.stop();
    removeRoot(root);
  }
}

test("scoped events send and acknowledge exactly the requested filters and assessment", async () => {
  for (const [extensions, flags, args] of [
    [[], ["--group", "workers"], { scope: "group", group: "workers" }],
    [
      [SUBSCRIBE_EVENTS_FILTER_CAPABILITY],
      ["--all", "--events", "spawned,exit", "--requester", "seat:lead"],
      { scope: "all", kinds: ["spawned", "exit"], requester: "seat:lead" },
    ],
    [[SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY], ["--all", "--assessed"], { scope: "all", assessed: true }],
    [
      [SUBSCRIBE_EVENTS_FILTER_CAPABILITY, SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY],
      ["--all", "--events", "activity", "--assessed"],
      { scope: "all", kinds: ["activity"], assessed: true },
    ],
  ] as const) {
    const label = flags.join(" ");
    const result = await subscribeAgainst([SUBSCRIBE_EVENTS_CAPABILITY, ...extensions], [...flags]);
    expect(result.requests, label).toEqual([{ verb: "subscribeEvents", args }]);
    expect(JSON.parse(result.out[0] ?? "null"), label).toEqual({
      ok: true,
      command: "subscribe",
      result: { subscribed: true, ...args },
    });
  }
});

test("a missing capability refuses the subscription without asking for a silently different stream", async () => {
  for (const [extensions, flags, missing] of [
    [[], ["--group", "workers", "--events", "exit"], "subscribe-events-filter"],
    [[SUBSCRIBE_EVENTS_FILTER_CAPABILITY], ["--all", "--assessed"], "subscribe-events-assessed"],
  ] as const) {
    const result = await subscribeAgainst([SUBSCRIBE_EVENTS_CAPABILITY, ...extensions], [...flags]);
    expect({ code: result.code, requests: result.requests }, missing).toEqual({
      code: REFUSED_EXIT,
      requests: [],
    });
    expect(result.out.join("\n"), missing).toContain(missing);
  }
});

describe("single-seat and invalid scoped subscriptions", () => {
  test("single-seat --events narrows the subscribe verb behind subscribe-filter and refuses older daemons", async () => {
    const accepted = await subscribeAgainst(
      [SUBSCRIBE_FILTER_CAPABILITY],
      ["worker-1", "--events", "exited,idle"],
      "subscribe",
    );
    expect(accepted.requests).toEqual([
      { verb: "subscribe", args: { seat: "worker-1", events: ["exited", "idle"] } },
    ]);
    expect(JSON.parse(accepted.out[0] ?? "null")).toEqual({
      ok: true,
      command: "subscribe",
      result: { subscribed: true, seat: "worker-1", events: ["exited", "idle"] },
    });

    const denied = await subscribeAgainst([], ["worker-1", "--events", "exited,idle"], "subscribe");
    expect({ code: denied.code, requests: denied.requests }).toEqual({
      code: REFUSED_EXIT,
      requests: [],
    });
    expect(denied.out.join("\n")).toContain(SUBSCRIBE_FILTER_CAPABILITY);
  });

  test("a scoped-only flag on one seat, or a kind the stream does not carry, is a usage error", async () => {
    const capabilities = [
      SUBSCRIBE_EVENTS_CAPABILITY,
      SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
      SUBSCRIBE_FILTER_CAPABILITY,
    ];
    const requesterSeat = await subscribeAgainst(capabilities, ["worker-1", "--requester", "host"]);
    const badSeatEvent = await subscribeAgainst(capabilities, ["worker-1", "--events", "spawned"]);
    const repeatedSeatEvent = await subscribeAgainst(capabilities, ["worker-1", "--events", "idle,idle"]);
    const unknownKind = await subscribeAgainst(capabilities, ["--all", "--events", "screen-hash-change"]);
    const repeated = await subscribeAgainst(capabilities, ["--all", "--events", "exit,exit"]);
    const assessedSeat = await subscribeAgainst(capabilities, ["worker-1", "--assessed"]);
    expect([
      requesterSeat.code,
      badSeatEvent.code,
      repeatedSeatEvent.code,
      unknownKind.code,
      repeated.code,
      assessedSeat.code,
    ]).toEqual([USAGE_EXIT, USAGE_EXIT, USAGE_EXIT, USAGE_EXIT, USAGE_EXIT, USAGE_EXIT]);
    expect([
      ...requesterSeat.requests,
      ...badSeatEvent.requests,
      ...repeatedSeatEvent.requests,
      ...unknownKind.requests,
      ...repeated.requests,
      ...assessedSeat.requests,
    ]).toEqual([]);
  });
});
