import { expect, test } from "bun:test";
import {
  MAX_WORKFLOW_PLAN_BYTES as MAX_PLAN_BYTES,
  MAX_WORKFLOW_REQUEST_BYTES as MAX_REQUEST_BYTES,
  WorkflowMessageReader as MessageReader,
  encodeWorkflowMessage as messageFrames,
} from "@seatd/client/workflow-frames";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { on, program } from "@seatd/workflow/program";
import { compileProgram } from "@seatd/workflow/reactions";
import { requireFit } from "./workflow-frames.policy.ts";

/* What goes between the workflow client and the coordinator: a message in as many frames as it takes, and no more. */

const CHUNK = 60_000;
/** As long as a run's id may be, and longer than a token. */
const WORD = 100;

function received(wire: Uint8Array, reader = new MessageReader(MAX_REQUEST_BYTES)): unknown {
  for (let at = 0; at < wire.length; at += CHUNK) {
    const message = reader.read(wire.subarray(at, at + CHUNK));
    if (message !== undefined) {
      return { message, isLast: at + CHUNK >= wire.length };
    }
  }
  return undefined;
}

test("a UTF-8 plan spanning any number of frames is delivered whole, only on the last frame", () => {
  const shortBytes = 10;
  for (const bytes of [shortBytes, MAX_FRAME_BYTES, MAX_PLAN_BYTES]) {
    const message = { action: "run", plan: "é".repeat(bytes / 2) };
    expect(received(messageFrames(message)), String(bytes)).toEqual({ message, isLast: true });
  }
});

test("a sender cannot make the coordinator hold more than a request may be", () => {
  const wire = messageFrames({ plan: "x".repeat(MAX_REQUEST_BYTES) });
  expect(() => received(wire)).toThrow("workflow message too large");
});

test("nothing may follow a message", () => {
  const wire = messageFrames({ action: "list" });
  const twice = new Uint8Array(Bun.concatArrayBuffers([wire, wire]));
  expect(() => received(twice)).toThrow("unexpected bytes");
  expect(() => received(twice.subarray(0, wire.length + 1))).toThrow("unexpected bytes");
});

test("a plan that fits is one a request can carry, and one that does not is refused with both sizes", () => {
  const plan = compileProgram(
    program({
      name: "fit",
      initial: {},
      reducers: [],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("work", {})),
        on({ id: "done", when: "done" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      action: "work",
      timeoutMs: 1000,
      contract: {
        scope: "desk",
        limit: 1,
        proof: "done",
        effects: { work: { input: {}, outcomes: { done: {} } } },
      },
    },
  );
  const room = MAX_PLAN_BYTES - new TextEncoder().encode(JSON.stringify(plan)).byteLength;
  const largest = { ...plan, name: plan.name + "x".repeat(room) };
  requireFit(largest);
  const message = { action: "run", id: "i".repeat(WORD), token: "t".repeat(WORD), plan: largest };
  expect(received(messageFrames(message))).toEqual({ message, isLast: true });
  expect(() => requireFit({ ...largest, name: `${largest.name}x` })).toThrow(
    `the plan is ${MAX_PLAN_BYTES + 1} bytes, and a run takes at most ${MAX_PLAN_BYTES}`,
  );
});
