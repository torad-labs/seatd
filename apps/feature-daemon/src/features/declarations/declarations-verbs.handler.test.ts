import { describe, expect, test } from "bun:test";
import { ERROR_CODES } from "@seatd/protocol/error-codes";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeclarationsFailure } from "./declarations.service.ts";
import { declarationsFailureOf } from "./declarations-verbs.handler.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

const seat = seatNamed("builder-a");

/** Each refused fleet lifecycle verb and the wire failure it answers. */
const fleetRows: readonly {
  readonly name: string;
  readonly failure: DeclarationsFailure;
  readonly wire: WireFailure;
}[] = [
  {
    name: "bad declaration fields are malformed with the service's reason",
    failure: { kind: "malformed", reason: "workDir must be an absolute path" },
    wire: { code: "MALFORMED", reason: "workDir must be an absolute path" },
  },
  {
    name: "a seat with no declaration and nothing supplied is malformed",
    failure: { kind: "notDeclared" },
    wire: { code: "MALFORMED", reason: "not declared and no --provider/--work-dir" },
  },
  {
    name: "a create-only declaration collides with a durable row or live seat",
    failure: { kind: "declarationExists", seat },
    wire: { code: "DECLARATION_EXISTS", reason: "declaration already exists: builder-a" },
  },
  {
    name: "a seat the daemon does not know is an unknown seat",
    failure: { kind: "unknownSeat", seat },
    wire: { code: "UNKNOWN_SEAT", reason: "unknown seat: builder-a" },
  },
  {
    name: "a seat that went away mid-verb is an unknown seat",
    failure: { kind: "seatGone", seat },
    wire: { code: "UNKNOWN_SEAT", reason: "unknown seat: builder-a" },
  },
  {
    name: "a start on a live seat is a failed spawn with the Fleet text",
    failure: { kind: "alreadyLive", seat },
    wire: { code: "SPAWN_FAILED", reason: "seat already spawned: builder-a" },
  },
  {
    name: "a taken episode label is a failed spawn",
    failure: { kind: "labelTaken", label: "ep-1" },
    wire: { code: "SPAWN_FAILED", reason: "episode label already in use: ep-1" },
  },
  {
    name: "an untrusted provider is a failed spawn",
    failure: { kind: "providerUntrusted", detail: "endpoint must be declared" },
    wire: { code: "SPAWN_FAILED", reason: "endpoint must be declared" },
  },
  {
    name: "a refused resume is a failed spawn with its reason",
    failure: { kind: "resumeRefused", reason: "picker-only resume is not automatable" },
    wire: { code: "SPAWN_FAILED", reason: "picker-only resume is not automatable" },
  },
  {
    name: "a failed launch is a failed spawn with its reason",
    failure: { kind: "launchFailed", reason: "exec failed" },
    wire: { code: "SPAWN_FAILED", reason: "exec failed" },
  },
  {
    name: "a declared name past the bound is malformed, as an invalid name is",
    failure: { kind: "nameRefused", refusal: { kind: "tooLong", bytes: 65 } },
    wire: { code: "MALFORMED", reason: "seat name is 65 bytes, longer than the 64 a seat may have" },
  },
  {
    name: "a declared name holding a lone surrogate is malformed, as an invalid name is",
    failure: { kind: "nameRefused", refusal: { kind: "loneSurrogate", index: 4 } },
    wire: {
      code: "MALFORMED",
      reason: "seat name holds a lone UTF-16 surrogate at index 4, which a seat's environment cannot carry",
    },
  },
  {
    name: "a full host is a backend refusal",
    failure: { kind: "capacityExhausted", detail: "host is full" },
    wire: { code: "BACKEND_DENIED", reason: "host is full" },
  },
  {
    name: "a shutting down daemon is a backend refusal",
    failure: { kind: "shuttingDown" },
    wire: { code: "BACKEND_DENIED", reason: "daemon shutting down" },
  },
];

describe("fleet lifecycle failures (15-fleet-commands.md §3.4)", () => {
  for (const row of fleetRows) {
    test(`${row.name}`, () => {
      expect(declarationsFailureOf(row.failure)).toEqual(row.wire);
    });
  }
  test("every refusal uses a protocol error code", () => {
    for (const row of fleetRows) {
      expect(ERROR_CODES).toContain(declarationsFailureOf(row.failure).code);
    }
  });
});
