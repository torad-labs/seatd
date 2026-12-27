import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { standIn } from "./_daemon-stand-in.ts";
import {
  action,
  args,
  catalog,
  transport as delivery,
  endpoint,
  envelope,
  fact,
  launch,
  receipt,
  recording,
  request,
} from "./_recording.ts";
import { catalogOf, turnClaim } from "./endpoint-catalog.policy.ts";
import { payloadOf } from "./endpoint-evidence.policy.ts";
import { Recording } from "./endpoint-recording.adapter.ts";
import { command } from "./managed.adapter.ts";

async function lookup(): Promise<ActionReceipt> {
  using directory = replayDirectory();
  using _daemon = standIn(directory.path, [MANAGED_CAPABILITY.lookup], {
    lookup: ({ launchKey, id }: JsonObject): JsonObject => {
      if (launchKey !== launch.launchKey || id !== delivery.id) {
        return { ok: true, result: { receipt: null } };
      }
      return { ok: true, result: { receipt: delivery } };
    },
  });
  const result = await command(directory.path, { op: "lookup", launchKey: launch.launchKey, id: args.id });
  if (result.receipt === null) {
    throw new Error("Missing transport receipt");
  }
  return result.receipt;
}

function promptRecording(canCancel = false): Recording {
  const prompt = { ...request, action: "agent.prompt", payload: '{"arguments":{"brief":"review"}}' };
  const agent = {
    ...catalog,
    interfaces: ["seatd/agent-turn@1"],
    actions: {
      ...(canCancel && {
        cancelTurn: {
          type: "object",
          required: ["turnActionId"],
          properties: { turnActionId: { type: "string" } },
        },
      }),
      prompt: { type: "object", required: ["brief"], properties: { brief: { type: "string" } } },
    },
    facts: {
      ...catalog.facts,
      "turn.started": { type: "object" },
      "turn.completed": { type: "object" },
    },
  } as const;
  const frame = catalogOf({ ...endpoint, actions: ["prompt"] }, agent);
  const journal = new Recording(launch, { frame, offset: 0 }, prompt);
  journal.observe({ ...action, action: "prompt", args: { brief: "review" } });
  journal.observe({
    ...fact,
    seq: 3,
    fact: "turn.started",
    factId: "started",
    payload: { id: args.id, turnId: "original", generation: 1 },
  });
  return journal;
}

const turn = {
  application: "reply",
  turnId: "original",
  generation: 1,
  outcome: "completed",
  result: { answer: "accepted", assisted: false, steerActor: "model", checkpoint: "not-proven" },
};

test("steering keeps the native reply but participant fields cannot invent or erase provenance", async () => {
  const transport = await lookup();
  const journal = promptRecording();
  const steered = { ...turn, lastSteer: { action: "guide", actor: "operator" } };
  journal.observe({ ...fact, payload: { id: args.id, receipt: steered } });
  const result = journal.evidence.confirmed(transport);
  expect(result?.outcome).toBe("turn.completed");
  expect(result?.fields).toEqual({
    answer: "accepted",
    turnId: "original",
    turnOutcome: "completed",
    assisted: true,
    steerActor: "operator",
    steerAction: "guide",
  });
});

test("an unrelated turn, generation or generic receipt cannot become a conversational verdict", async () => {
  const transport = await lookup();
  const forged = { ...receipt, request: payloadOf(promptRecording().evidence.request).request };
  for (const invalid of [{ ...turn, generation: 2 }, { ...turn, turnId: "foreign" }, forged]) {
    const journal = promptRecording();
    expect(() => journal.observe({ ...fact, payload: { id: args.id, receipt: invalid } })).toThrow(
      "Conflicting",
    );
    expect(journal.evidence.confirmed(transport)).toBeUndefined();
  }
});

test("closed transport without the matching application is unresolved, even with a later operation's proof", async () => {
  const transport = await lookup();
  const journal = recording();
  journal.observe({ ...fact, payload: { ...fact.payload, id: "other" } });
  journal.observe({ ...envelope, seq: 5, kind: "closed", code: 0, isSealed: true });
  expect(journal.evidence.confirmed(transport)).toBeUndefined();
});

test("only the verified prompt owner can attest a targeted cancellation", async () => {
  const transport = await lookup();
  const journal = promptRecording(true);
  const { catalog: cancellable, request: prompt } = journal.evidence;
  const cancelled = { ...turn, outcome: "cancelled", result: { turnProof: "invented" } };
  journal.observe({ ...fact, payload: { id: args.id, receipt: cancelled } });
  const receiptOfTurn = journal.evidence.confirmed(transport);
  expect(receiptOfTurn?.outcome).toBe("check.unknown");
  expect(receiptOfTurn?.fields?.turnProof).toBeString();
  expect(receiptOfTurn?.fields?.turnProof).not.toBe("invented");
  const agent = promptRecording().evidence.catalog;
  const claim = turnClaim(cancellable, prompt);
  expect(claim).toBeString();
  expect(turnClaim(agent, prompt)).toBeNull();
  expect(turnClaim({ ...cancellable, interfaces: [] }, prompt)).toBeNull();
  expect(turnClaim({ ...cancellable, revision: "other" }, prompt)).not.toBe(claim);
  expect(turnClaim(cancellable, { ...prompt, operation: "other" })).not.toBe(claim);
  expect(
    turnClaim(cancellable, {
      ...prompt,
      binding: { ...prompt.binding, generation: prompt.binding.generation + 1 },
    }),
  ).not.toBe(claim);
});
