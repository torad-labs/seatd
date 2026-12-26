import { expect, test } from "bun:test";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { answer, launch, message, permission, pipe } from "./_actions.ts";
import { digest } from "./action-fingerprint.service.ts";
import type { Ledger } from "./action-ledger.machine.ts";
import { memoryJournal } from "./action-ledger.memory.ts";
import type { ActionDriver } from "./action-server.port.ts";
import { ActionServer } from "./action-server.service.ts";
import type { Grant } from "./pipe-capability.policy.ts";

const grant: Grant = {
  ...pipe,
  sender: "guest",
  allowedActions: ["answer_prompt"],
  targetEntity: permission,
  callFingerprint: "call",
  argsDigest: digest(answer.payload),
};
function setup(hasWork?: (action: PipeAction) => boolean): {
  server: ActionServer;
  ports: ConstructorParameters<typeof ActionServer>[1];
  token: string;
  writes: PipeAction[];
  frames: ActionReceipt[];
} {
  const writes: PipeAction[] = [];
  const frames: ActionReceipt[] = [];
  const journal = memoryJournal<Ledger>();
  const driver: ActionDriver = {
    entity: () => permission,
    activity: () => ({ generation: 1, active: [] }),
    actuate(action: PipeAction): ReturnType<ActionDriver["actuate"]> {
      writes.push(action);
      return Promise.resolve({ outcome: "uncertain" });
    },
  };
  const ports = {
    journal,
    driver,
    ...(hasWork !== undefined && { hasWork }),
    publish(receipt: ActionReceipt): void {
      frames.push(receipt);
    },
    fault(cause: unknown): never {
      throw cause;
    },
  };
  const server = new ActionServer(launch, ports);
  return { server, ports, token: server.ownerToken, writes, frames };
}
test("a changed assignment fences already queued input and its late retry on either path", () => {
  let current = "task:1";
  const { server, token, writes } = setup((candidate) => candidate.workId === current);
  const action = { ...message, workId: current };
  expect(server.socket({ token, action })).toMatchObject({ outcome: "accepted" });
  current = "task:2";
  server.ready(pipe);
  expect(server.daemon.pipeInput({ token, action })).toMatchObject({
    outcome: "refused",
    reason: "forbidden",
  });
  expect(server.socket({ token, action: { ...action, id: "late" } })).toMatchObject({ outcome: "refused" });
  const next = { ...action, id: "next", workId: current };
  expect(server.daemon.pipeInput({ token, action: next })).toMatchObject({ outcome: "accepted" });
  expect(writes).toEqual([next]);
});

test("only the registered owner recovers a lost admission, without a second delivery", () => {
  const { server, ports, token, writes, frames } = setup();
  // The owner's claim is on disk before its first action.
  const conflicting = { ...launch, request: { ...launch.request, owner: "other" } };
  expect(() => new ActionServer(conflicting, ports)).toThrow();
  const first = server.socket({ token, action: message });
  expect(first).toMatchObject({ outcome: "accepted" });
  const lookup = { sender: message.sender, id: message.id };
  expect(server.daemon.pipeControl({ token, lookup })).toEqual(first);
  expect(server.daemon.pipeInput({ token, action: { ...message, payload: "different" } })).toMatchObject({
    reason: "id_conflict",
  });
  server.ready(pipe);
  expect(writes).toEqual([message]);
  expect(() => new ActionServer({ ...launch, status: "reserved" }, ports)).toThrow();
  expect(() => new ActionServer(conflicting, ports)).toThrow();
  const recovered = new ActionServer({ ...launch, status: "ready" }, ports);
  const auth = { token: recovered.ownerToken };
  expect(recovered.daemon.pipeInput({ ...auth, action: message })).toMatchObject({ outcome: "uncertain" });
  expect(writes).toEqual([message]);
  recovered.evidence({ ...lookup, generation: 1, outcome: "entered" });
  expect(recovered.socket({ ...auth, lookup })).toMatchObject({ outcome: "entered" });
  expect(frames.map((row) => row.outcome)).toEqual(["accepted", "uncertain", "entered"]);
});
test("grants bind argument, caller, source and exact live card, and expire together", () => {
  const { server, token, writes } = setup();
  expect(server.grant("observer", grant)).toBeUndefined();
  expect(server.grant(token, { ...grant, sender: "desk" })).toBeUndefined();
  expect(server.grant(token, { ...grant, source: "elsewhere" })).toBeUndefined();
  const action = { ...answer, sender: "guest" };
  const question = server.grant(token, { ...grant, allowedActions: ["answer_question"] });
  const wrongGrant = { ...action, id: "wrong-grant" };
  expect(server.socket({ token: question ?? "", action: wrongGrant })).toMatchObject({ reason: "forbidden" });
  expect(
    server.socket({ token, action: { ...answer, id: "wrong-kind", kind: "answer_question" } }),
  ).toMatchObject({
    reason: "stale_target",
  });
  expect(
    server.socket({ token, action: { ...answer, id: "wrong", payload: { callFingerprint: "other" } } }),
  ).toMatchObject({ reason: "stale_target" });
  expect(server.socket({ token, action: { ...message, expectedChild: 4 } })).toMatchObject({
    reason: "stale_child",
  });
  expect(writes).toEqual([]);

  const guest = server.grant(token, grant);
  if (guest === undefined) {
    throw new Error("missing grant");
  }
  // A new grant cannot retroactively authorize the same denied admission.
  expect(server.socket({ token: guest, action: wrongGrant })).toMatchObject({ reason: "forbidden" });
  expect(server.grant(guest, grant)).toBeUndefined();
  expect(server.socket({ token: guest, action: answer })).toEqual({ error: "forbidden" });
  expect(server.socket({ token: guest, action: { ...action, id: "bad", payload: null } })).toMatchObject({
    reason: "forbidden",
  });
  expect(server.socket({ token: guest, action })).toMatchObject({ outcome: "accepted" });
  expect(writes).toEqual([action]);
  server.replace({ ...pipe, generation: 2 });
  expect(server.socket({ token: guest, action })).toEqual({ error: "forbidden" });
  expect(server.socket({ token, action: answer })).toEqual({ error: "forbidden" });
  expect(server.socket({ token: server.ownerToken, action: answer })).toMatchObject({
    reason: "stale_generation",
  });
  expect(writes).toEqual([action]);
});
test("a setting still queued when the program is replaced is given to the next one, once it is ready", () => {
  const { server, token, writes } = setup();
  server.ready(pipe);
  const model = { ...message, id: "model", kind: "set_model", payload: "v2", expectedGeneration: 1 };
  const effort = { ...model, id: "effort", kind: "set_effort", payload: "high" };
  const text = { ...message, id: "text" };
  for (const action of [model, effort, text]) {
    server.daemon.pipeInput({ token, action });
  }
  expect(writes).toEqual([model]);

  server.replace({ ...pipe, generation: 2 });
  const owner = server.ownerToken;
  expect(server.socket({ token: owner, lookup: text })).toMatchObject({
    outcome: "refused",
    reason: "retired",
    detail: "the program was replaced",
  });
  expect(server.socket({ token: owner, lookup: effort })).toMatchObject({
    outcome: "accepted",
    generation: 2,
  });
  expect(writes).toEqual([model]);

  server.ready({ ...pipe, generation: 2 });
  expect(writes).toEqual([model, { ...effort, expectedGeneration: 2 }]);
  server.evidence({ ...effort, outcome: "applied", generation: 2 });
  expect(server.configuration("effort").applied?.desired).toBe("high");
  expect(server.socket({ token: owner, action: effort })).toMatchObject({ outcome: "applied" });
});
test("the receiver accounts for blocked messages in drain and cancellation receipts", () => {
  const { server, token, writes } = setup();
  const action = { ...message, workId: "work" };
  const drain = { ...message, class: "control", kind: "drain", id: "drain" };
  server.daemon.pipeInput({ action, token });
  server.socket({ token, action: drain });
  expect(server.socket({ token, lookup: drain })).toMatchObject({ drain: { transport: false } });
  expect(
    server.socket({ token, action: { ...drain, id: "cancel", kind: "cancel_work", workId: "work" } }),
  ).toMatchObject({ cancellation: { abandoned: 1 } });
  server.ready(pipe);
  expect(writes).toEqual([]);
  expect(server.socket({ token, lookup: message })).toMatchObject({ reason: "cancelled" });
});
test("readiness gates a config ticket and late failures cannot overwrite its successor", () => {
  const { server, token, writes } = setup();
  const barrier = { ...message, kind: "set_mode", payload: "plan" };
  server.socket({ token, action: barrier });
  server.socket({ token, action: barrier });
  server.socket({ token, action: { ...message, id: "held" } });
  server.ready({ ...pipe, child: 8 });
  expect(writes).toEqual([]);
  server.ready(pipe);
  expect(writes).toEqual([barrier]);
  expect(server.configuration("mode").desired?.desired).toBe("plan");
  expect(server.configuration("mode").applied).toBeUndefined();
  server.evidence({ ...message, outcome: "applied", generation: 1 });
  expect(server.configuration("mode").applied?.desired).toBe("plan");
  expect(writes.at(-1)?.id).toBe("held");
  server.evidence({ ...message, id: "held", outcome: "entered", generation: 1 });
  server.socket({ token, action: { ...message, id: "model", kind: "set_model", payload: "v1" } });
  const evidence = { id: "model", sender: message.sender, generation: 1, outcome: "refused" } as const;
  server.evidence({ ...evidence, outcome: "entered" });
  expect(server.configuration("model").desired?.status).toBe("pending");
  server.evidence({ ...evidence, failure: { kind: "closedBeforeAnswer" } });
  server.evidence({ ...evidence, failure: { kind: "launchFailed", words: "spawn" } });
  expect(server.configuration("model").desired?.status).toEqual({ kind: "launchFailed", words: "spawn" });
  server.socket({ token, action: { ...message, id: "next", kind: "set_model", payload: "v2" } });
  server.evidence({ ...evidence, detail: "unavailable" });
  server.evidence({ ...evidence, failure: { kind: "closedBeforeAnswer" } });
  expect(server.socket({ token, lookup: { ...message, id: "model" } })).toMatchObject({
    failure: { kind: "refused", words: "unavailable" },
  });
  expect(server.configuration("model").desired?.desired).toBe("v2");
  server.retire("the program is gone");
  expect(server.socket({ token, action: { ...message, id: "new" } })).toMatchObject({
    reason: "retired",
    detail: "the program is gone",
  });
});
test("a queued delegation must still match live state when the driver becomes ready", () => {
  const { ports, writes } = setup();
  let state = "open";
  const server = new ActionServer(launch, {
    ...ports,
    driver: { ...ports.driver, entity: () => ({ ...permission, state }) },
  });
  const token =
    server.grant(server.ownerToken, {
      sender: "guest",
      source: "pipe",
      generation: 1,
      allowedActions: ["input"],
      targetEntity: permission,
    }) ?? "";
  const action = { ...message, sender: "guest", targetEntity: { kind: "prompt", id: "card" } };
  expect(server.socket({ token, action })).toMatchObject({ outcome: "accepted" });
  state = "closed";
  server.ready(pipe);
  expect(server.socket({ token, lookup: action })).toMatchObject({ reason: "forbidden" });
  expect(writes).toEqual([]);
});

test("lost acknowledgments can be recovered after capture stops admitting input", () => {
  const { ports } = setup();
  let healthy = true;
  const server = new ActionServer({ ...launch, status: "ready" }, { ...ports, canPublish: () => healthy });
  const request = { token: server.ownerToken, action: message };
  expect(server.daemon.atBoundary(request)).toMatchObject({ outcome: "accepted" });
  server.evidence({ sender: message.sender, id: message.id, generation: 1, outcome: "applied" });
  healthy = false;
  expect(server.daemon.atBoundary(request)).toMatchObject({ outcome: "applied" });
  expect(server.daemon.atBoundary({ ...request, action: { ...message, payload: "changed" } })).toMatchObject({
    reason: "id_conflict",
  });
  expect(server.daemon.atBoundary({ ...request, action: { ...message, id: "new" } })).toEqual({
    error: "invalid",
  });
});

test("a busy boundary reserves no ID, but prior receipts remain available and socket pins stay exact", () => {
  const { server, token } = setup();
  const request = { token, action: message };
  const next = { token, action: { ...message, id: "next" } };
  expect(server.daemon.atBoundary(request)).toEqual({ error: "busy" });
  server.ready(pipe);
  expect(server.daemon.atBoundary(request)).toMatchObject({ outcome: "accepted" });
  expect(server.daemon.atBoundary(next)).toEqual({ error: "busy" });
  expect(server.socket({ token, lookup: next.action })).toEqual({ error: "missing" });
  server.evidence({ sender: message.sender, id: message.id, generation: 1, outcome: "applied" });
  expect(server.daemon.atBoundary(next)).toMatchObject({ outcome: "accepted" });
  expect(server.daemon.atBoundary(request)).toMatchObject({ outcome: "applied" });
  expect(server.socket({ token, action: { ...message, expectedGeneration: 2 } })).toMatchObject({
    reason: "id_conflict",
  });
});
