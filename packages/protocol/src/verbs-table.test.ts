import { expect, test } from "bun:test";
import { helloCapabilities, PORT_CAPABILITIES } from "./capabilities.ts";
import { isBindingMode } from "./verb-spec.ts";
import { VERB_ADDED_CAPABILITIES, VERB_CAPABILITIES, VERB_NAMES, verbSpecOf } from "./verbs.ts";

/**
 * Every verb, in the order the wire's table lists them: the argument that names the seat it addresses, the capability
 * a client checks before it asks (protocol 1's own verbs need none), who may call it (anyone, or the local host
 * alone), whether an attach token may call it on its own seat, what the web gateway takes it for (watching,
 * controlling, or nothing it may ask), and whether its answer waits. A new verb is a new last line.
 */
const VERBS: readonly string[] = [
  "spawn - - anyone - control",
  "write seat - anyone own control",
  "submit seat - anyone - control",
  "readScreen seat - anyone own watch",
  "resize seat - anyone own control",
  "signal seat - anyone - control",
  "kill seat - anyone - control",
  "attach seat - anyone own control",
  "subscribe seat - anyone - watch",
  "list - - anyone - watch",
  "alive seat - anyone - watch",
  "quiesce - - anyone - control",
  "whoami - - anyone - watch",
  "attach_token_mint seat - anyone - control",
  "declare seat seat-lifecycle anyone - control",
  "undeclare seat seat-lifecycle anyone - control",
  "start seat seat-lifecycle anyone - control",
  "stop seat seat-lifecycle anyone - control",
  "resume seat seat-lifecycle anyone - control",
  "restart seat seat-lifecycle anyone - control",
  "recover - seat-lifecycle anyone - control",
  "sendMessage seat seat-messaging anyone - control",
  "deliveryStatus - seat-messaging anyone - watch waits",
  "status seat seat-status anyone - watch",
  "identify - token-identify anyone - control",
  "capture seat capture-scrollback anyone - watch",
  "watch seat watch-viewport anyone own watch",
  "watchResize seat watch-viewport anyone own watch",
  "sessionInspect seat session-identity anyone - watch",
  "sessionBind seat session-identity anyone - control",
  "sessionClear seat session-identity anyone - control",
  "workspaceList - workspaces anyone - watch",
  "workspaceGet - workspaces anyone - watch",
  "workspaceCreate - workspaces anyone - control",
  "workspaceEdit - workspaces anyone - control",
  "workspaceDelete - workspaces anyone - control",
  "readStyledScreen seat styled-screen anyone - control",
  "seatInfo seat seat-info anyone - control",
  "seatProcessCheck seat seat-process-check anyone - control",
  "signalLeader seat signal-leader anyone - control",
  "waitFor - wait-for anyone - control waits",
  "signalChannel - wait-for anyone - control",
  "logOutput seat output-log anyone - control",
  "respawn seat spawn-options anyone - control",
  "groupSet - seat-groups anyone - control",
  "groupStatus - seat-groups anyone - control",
  "screenState seat screen-state anyone - control",
  "seatUsage - seat-usage anyone - control",
  "activityHistory seat activity-history anyone own control",
  "pipeSpawn - pipe-seats anyone - control",
  "pipeModelSwitches - pipe-model-switches anyone - control",
  "pipeReport seat pipe-seats anyone - control",
  "pipeInput seat pipe-input anyone - control",
  "pipeControl seat pipe-control anyone - control",
  "seatRename seat seat-rename anyone - control",
  "bypassOnFirstLaunch - first-launch-bypass anyone - control",
  "harnessProfilesCheck - harness-profiles-check anyone - control",
  "resolveSession - durable-inbox anyone - control",
  "inboxStatus - durable-inbox anyone - control",
  "killEpisode - kill-episode anyone - control",
  "submitDraft seat submit-draft anyone - control",
  "spawnIsolated - isolated-seats-v1 host - -",
  "isolationStatus - isolated-seats-v1 host - -",
  "isolationReconcile - isolated-seats-v1 host - -",
  "done - seat-done anyone - control",
  "result seat seat-done anyone own control",
  "waitCapacity - capacity-wait anyone - control waits",
  "builds - builds anyone - control",
  "subscribeEvents - subscribe-events anyone - watch",
  "waitMemory - memory-wait anyone - - waits",
];

/**
 * The hello's capabilities, in the order a client reads them. The list only grows at its end, so a client that knows
 * the older ones finds each where it was: a new capability is a new last line.
 */
const HELLO: readonly string[] = [
  "attach-event-diverged",
  "attach-stream",
  "viewport-attach",
  "write-enc",
  "fleet-lifecycle",
  "fleet-messaging",
  "fleet-status",
  "token-identify",
  "exit-detail",
  "seat-lifecycle",
  "seat-messaging",
  "seat-status",
  "kill-episode-label",
  "whoami-kind",
  "capture-scrollback",
  "watch-viewport",
  "activity-evidence",
  "session-identity",
  "workspaces",
  "styled-screen",
  "seat-info",
  "wait-for",
  "output-log",
  "spawn-options",
  "bounded-output-log",
  "spawn-grid",
  "spawn-detached",
  "seat-groups",
  "declare-if-absent",
  "seat-process-check",
  "screen-state",
  "work-label",
  "seat-usage",
  "activity-history",
  "pipe-seats",
  "seat-rename",
  "verbatim-turn",
  "pipe-input",
  "first-launch-bypass",
  "harness-profiles-check",
  "durable-inbox",
  "pipe-swap-reports",
  "pipe-peer-socket",
  "pipe-control",
  "kill-episode",
  "submit-draft",
  "isolated-seats-v1",
  "seat-done",
  "capacity-wait",
  "pipe-seat-rename",
  "builds",
  "signal-leader",
  "seat-classification",
  "subscribe-events",
  "silent-for",
  "pipe-child-seats-changed",
  "subscribe-events-filter",
  "subscribe-events-assessed",
  "pipe-control-effort",
  "pipe-model-switches",
  "seat-activity-wait",
  "delivery-state-wait",
  "memory-wait",
];

const CALLERS = { everyone: "anyone", hostOnly: "host" };
const ATTACH = { ownSeat: "own", never: "-" };
const WEB = { watch: "watch", control: "control", never: "-" };

test("every verb keeps its place, its seat argument, its capability, who may call it and whether it waits", () => {
  const table = VERB_NAMES.map((verb) => {
    const { targetArgument = "-", capability = "-", access, waits } = verbSpecOf(verb);
    const row = [
      verb,
      targetArgument,
      capability,
      CALLERS[access.callers],
      ATTACH[access.attach],
      WEB[access.web],
    ];
    if (waits) {
      row.push("waits");
    }
    return row.join(" ");
  });
  expect(table).toEqual([...VERBS]);
});

test("every verb declares a valid K2 binding mode and non-empty target relations", () => {
  for (const verb of VERB_NAMES) {
    const { access } = verbSpecOf(verb);
    expect(isBindingMode(access.mode)).toBe(true);
    expect(access.targetRelations.length).toBeGreaterThan(0);
  }
  const hostOnly = VERB_NAMES.filter((verb) => verbSpecOf(verb).access.callers === "hostOnly");
  expect(
    hostOnly.map((verb) => ({
      verb,
      mode: verbSpecOf(verb).access.mode,
      targetRelations: verbSpecOf(verb).access.targetRelations,
    })),
  ).toEqual(hostOnly.map((verb) => ({ verb, mode: "admin", targetRelations: ["host"] })));
});

test("the hello keeps every capability in its place and names the one each verb is behind", () => {
  const hello = helloCapabilities(VERB_CAPABILITIES);
  expect(hello).toEqual([...HELLO]);
  const places = VERB_ADDED_CAPABILITIES.map(({ place }) => place);
  expect(places).toEqual(places.map((_, index) => PORT_CAPABILITIES.length + 1 + index));
  const unavailable = VERB_NAMES.filter((verb) => {
    const name = verbSpecOf(verb).capability;
    return name !== undefined && !hello.includes(name);
  });
  expect(unavailable).toEqual([]);
});
