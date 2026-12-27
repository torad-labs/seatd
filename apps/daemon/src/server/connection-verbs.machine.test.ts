import { describe, expect, test } from "bun:test";
import {
  answering,
  authenticated,
  observerRegistered,
  observerRegistrationFailed,
  outbound,
  type Row,
  rearm,
  streaming,
  streamingAnswering,
  suspend,
  verb,
} from "./_connection-machine-world.ts";
import { transitionConnection } from "./connection.machine.ts";

const rows: readonly Row[] = [
  {
    name: "watch opens an observer and holds the idle lease like attach",
    from: authenticated,
    event: verb("watch"),
    to: answering,
    effects: [suspend, { kind: "startStream", verb: "watch" }],
  },
  {
    name: "watchResize while streaming is dispatched without opening another observer",
    from: streaming,
    event: verb("watchResize"),
    to: streamingAnswering,
    effects: [{ kind: "dispatch", verb: "watchResize" }],
  },
  {
    name: "a second observer while streaming keeps the lease suspended and adds no effect",
    from: streaming,
    event: observerRegistered,
    to: streaming,
    effects: [],
  },
  {
    name: "a refused second registration while streaming keeps the stream and the suspended lease",
    from: streaming,
    event: observerRegistrationFailed,
    to: streaming,
    effects: [],
  },
  {
    name: "an accepted outbound write while authenticated renews the idle lease",
    from: authenticated,
    event: outbound(true),
    to: authenticated,
    effects: [rearm],
  },
  {
    name: "an outbound write the transport refused does not renew the idle lease",
    from: authenticated,
    event: outbound(false),
    to: authenticated,
    effects: [],
  },
  {
    name: "an accepted outbound write while streaming keeps the lease suspended",
    from: streaming,
    event: outbound(true),
    to: streaming,
    effects: [],
  },
  {
    name: "a refused outbound write while streaming changes nothing",
    from: streaming,
    event: outbound(false),
    to: streaming,
    effects: [],
  },
  {
    name: "a refused attach stays authenticated and replies the refusal",
    from: authenticated,
    event: verb("attach", false),
    to: authenticated,
    effects: [rearm, { kind: "refuseVerb", verb: "attach" }],
  },
  {
    name: "any other verb is dispatched in order and holds the idle lease until it settles",
    from: authenticated,
    event: verb("write"),
    to: answering,
    effects: [suspend, { kind: "dispatch", verb: "write" }],
  },
  {
    name: "a refused verb replies the refusal and re-arms the idle lease",
    from: authenticated,
    event: verb("kill", false),
    to: authenticated,
    effects: [rearm, { kind: "refuseVerb", verb: "kill" }],
  },
  {
    name: "write while streaming is dispatched",
    from: streaming,
    event: verb("write"),
    to: streamingAnswering,
    effects: [{ kind: "dispatch", verb: "write" }],
  },
  {
    name: "resize while streaming is dispatched",
    from: streaming,
    event: verb("resize"),
    to: streamingAnswering,
    effects: [{ kind: "dispatch", verb: "resize" }],
  },
  {
    name: "readScreen while streaming is dispatched",
    from: streaming,
    event: verb("readScreen"),
    to: streamingAnswering,
    effects: [{ kind: "dispatch", verb: "readScreen" }],
  },
  {
    name: "another verb while streaming is dispatched, as the legacy dispatches every verb",
    from: streaming,
    event: verb("alive"),
    to: streamingAnswering,
    effects: [{ kind: "dispatch", verb: "alive" }],
  },
  {
    name: "a second subscribe while streaming adds an observer",
    from: streaming,
    event: verb("subscribe"),
    to: streamingAnswering,
    effects: [{ kind: "startStream", verb: "subscribe" }],
  },
  {
    name: "a subscribeEvents while streaming adds an observer",
    from: streaming,
    event: verb("subscribeEvents"),
    to: streamingAnswering,
    effects: [{ kind: "startStream", verb: "subscribeEvents" }],
  },
  {
    name: "a refused verb while streaming replies the refusal",
    from: streaming,
    event: verb("kill", false),
    to: streaming,
    effects: [{ kind: "refuseVerb", verb: "kill" }],
  },
  {
    name: "the last observer leaving re-arms the idle lease",
    from: streaming,
    event: { kind: "lastObserverGone" },
    to: authenticated,
    effects: [rearm],
  },
];

describe("connection machine: verbs and traffic", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionConnection(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});
