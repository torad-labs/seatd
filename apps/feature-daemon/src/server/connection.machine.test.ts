import { describe, expect, test } from "bun:test";
import {
  accepted,
  accepting,
  answering,
  authenticated,
  closed,
  closingAfterAuth,
  closingFromPreAuth,
  destroy,
  MAX_UNAUTHENTICATED_CONNECTIONS,
  observerRegistered,
  observerRegistrationFailed,
  outbound,
  preAuth,
  principal,
  type Row,
  rearm,
  resolvedToken,
  streaming,
  streamingAnswering,
  suspend,
  token,
  verb,
  verbSettled,
} from "./_connection-machine-world.ts";
import { transitionConnection } from "./connection.machine.ts";
import type { ConnectionInput, ConnectionState } from "./connection.types.ts";

const rows: readonly Row[] = [
  {
    name: "a connection accepted with 31 others unauthenticated waits for its token, deadline armed",
    from: accepting,
    event: accepted(MAX_UNAUTHENTICATED_CONNECTIONS - 1),
    to: preAuth,
    effects: [{ kind: "holdUnauthenticatedSlot" }, { kind: "armAuthDeadline", ms: 5000 }],
  },
  {
    name: "a connection accepted with 32 already unauthenticated is destroyed",
    from: accepting,
    event: accepted(MAX_UNAUTHENTICATED_CONNECTIONS),
    to: closed,
    effects: [destroy],
  },
  {
    name: "a token that resolves authenticates, sends the hello and arms the idle lease",
    from: preAuth,
    event: resolvedToken,
    to: authenticated,
    effects: [
      { kind: "cancelAuthDeadline" },
      { kind: "releaseUnauthenticatedSlot" },
      { kind: "bindSession", principal, token },
      { kind: "sendHello" },
      rearm,
    ],
  },
  {
    name: "an invalid token is refused and the socket ended",
    from: preAuth,
    event: { kind: "tokenFrame", outcome: { kind: "refused", refusal: "invalidToken" } },
    to: closingFromPreAuth,
    effects: [{ kind: "refuseToken", refusal: "invalidToken" }, { kind: "endSocket" }],
  },
  {
    name: "a token already connected elsewhere is refused and the socket ended",
    from: preAuth,
    event: { kind: "tokenFrame", outcome: { kind: "refused", refusal: "alreadyConnected" } },
    to: closingFromPreAuth,
    effects: [{ kind: "refuseToken", refusal: "alreadyConnected" }, { kind: "endSocket" }],
  },
  {
    name: "the auth deadline destroys a silent peer and frees its slot",
    from: preAuth,
    event: { kind: "authDeadline" },
    to: closed,
    effects: [destroy, { kind: "releaseConnection", hasUnauthenticatedSlot: true }],
  },
  {
    name: "an authorized attach runs its handler, holds the idle lease while it runs and stays authenticated until an observer exists",
    from: authenticated,
    event: verb("attach"),
    to: answering,
    effects: [suspend, { kind: "startStream", verb: "attach" }],
  },
  {
    name: "an authorized subscribe runs its handler, holds the idle lease while it runs and stays authenticated until an observer exists",
    from: authenticated,
    event: verb("subscribe"),
    to: answering,
    effects: [suspend, { kind: "startStream", verb: "subscribe" }],
  },
  {
    name: "an authorized subscribeEvents runs its handler, holds the idle lease while it runs and stays authenticated until an observer exists",
    from: authenticated,
    event: verb("subscribeEvents"),
    to: answering,
    effects: [suspend, { kind: "startStream", verb: "subscribeEvents" }],
  },
  {
    name: "a registered observer makes the connection stream and keeps the idle lease suspended",
    from: answering,
    event: observerRegistered,
    to: streamingAnswering,
    effects: [suspend],
  },
  {
    name: "a refused registration leaves the connection authenticated, the lease held until the verb settles",
    from: answering,
    event: observerRegistrationFailed,
    to: answering,
    effects: [],
  },
  {
    name: "a verb that settles re-arms the idle lease from its answer",
    from: answering,
    event: verbSettled,
    to: authenticated,
    effects: [rearm],
  },
  {
    name: "a streaming verb that settles once its observer exists leaves the lease suspended",
    from: streamingAnswering,
    event: verbSettled,
    to: streaming,
    effects: [],
  },
  {
    name: "an accepted outbound write while a verb runs renews nothing, its settling re-arms the lease",
    from: answering,
    event: outbound(true),
    to: answering,
    effects: [],
  },
  {
    name: "an idle deadline cannot cut a verb that is still being answered",
    from: answering,
    event: { kind: "idleDeadline" },
    to: answering,
    effects: [],
  },
  {
    name: "the last observer leaving while a verb runs keeps the lease held for that verb",
    from: streamingAnswering,
    event: { kind: "lastObserverGone" },
    to: answering,
    effects: [],
  },
];

const rejections: readonly { readonly from: ConnectionState; readonly event: ConnectionInput }[] = [
  { from: accepting, event: resolvedToken },
  { from: accepting, event: { kind: "socketClosed" } },
  { from: preAuth, event: verb("write") },
  { from: preAuth, event: verbSettled },
  { from: preAuth, event: { kind: "idleDeadline" } },
  { from: preAuth, event: accepted(0) },
  { from: preAuth, event: observerRegistered },
  { from: preAuth, event: observerRegistrationFailed },
  { from: preAuth, event: outbound(true) },
  { from: accepting, event: observerRegistered },
  { from: accepting, event: outbound(true) },
  { from: authenticated, event: resolvedToken },
  { from: authenticated, event: { kind: "lastObserverGone" } },
  { from: authenticated, event: { kind: "authDeadline" } },
  { from: streaming, event: { kind: "idleDeadline" } },
  { from: streaming, event: resolvedToken },
  { from: closingAfterAuth, event: { kind: "lastObserverGone" } },
  { from: closed, event: verb("write") },
  { from: closed, event: { kind: "authDeadline" } },
];

function run(from: ConnectionState, inputs: readonly ConnectionInput[]): ConnectionState {
  return inputs.reduce((state, input) => transitionConnection(state, input).state, from);
}

describe("connection machine: the handshake and the observer", () => {
  test("an attach that registers nothing leaves the connection subject to idle expiry", () => {
    const afterRefusal = run(authenticated, [verb("attach"), observerRegistrationFailed, verbSettled]);
    expect(afterRefusal).toEqual(authenticated);
    expect(transitionConnection(afterRefusal, { kind: "idleDeadline" })).toEqual({
      state: closingAfterAuth,
      effects: [{ kind: "sendIdleTimeout" }, destroy],
    });
  });

  test("a refused attach followed by a good one ends up streaming, and the last observer leaving frees the lease", () => {
    const streamingAgain = run(authenticated, [
      verb("attach"),
      observerRegistrationFailed,
      verbSettled,
      verb("attach"),
      observerRegistered,
      verbSettled,
    ]);
    expect(streamingAgain).toEqual(streaming);
    expect(transitionConnection(streamingAgain, { kind: "lastObserverGone" })).toEqual({
      state: authenticated,
      effects: [rearm],
    });
  });

  test("a verb that outlasts the idle lease is answered, and the lease runs again from its answer", () => {
    const running = run(authenticated, [verb("recover"), outbound(true)]);
    expect(running).toEqual(answering);
    expect(transitionConnection(running, { kind: "idleDeadline" }).state).toEqual(answering);
    expect(transitionConnection(running, verbSettled)).toEqual({ state: authenticated, effects: [rearm] });
  });

  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionConnection(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }

  for (const row of rejections) {
    test(`${row.event.kind} in ${row.from.kind} is rejected and changes nothing`, () => {
      expect(transitionConnection(row.from, row.event)).toEqual({
        state: row.from,
        effects: [{ kind: "rejected", event: row.event.kind, state: row.from.kind }],
      });
    });
  }
});
