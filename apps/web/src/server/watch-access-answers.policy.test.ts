import { expect, test } from "bun:test";
import { VERB_NAMES } from "@seatd/protocol/verbs";
import { ATTACH_TOKEN_MINT } from "@seatd/protocol/verbs-session";
import { canForwardWebFrame } from "./watch-access.policy.ts";

/** The verbs the daemon's own extensions serve, which reach the gateway by name alone. */
const EXTENSION_VERBS: readonly string[] = [
  "fleet",
  "fleetMeter",
  "fleetCurrent",
  "attemptLeases",
  "taskSignals",
];

/**
 * What the gateway forwards to the daemon from a browser, for each verb: `+` when it forwards the frame and `-`
 * when it refuses it, for a watch grant and then a control grant. Every core verb and every extension verb has a
 * row, and each answer is the one the gateway gave when access moved into the verb table, so the move is held to
 * change none of them.
 */
const ANSWERS: Readonly<Record<string, string>> = {
  spawn: "-+",
  write: "-+",
  submit: "-+",
  readScreen: "++",
  resize: "-+",
  signal: "-+",
  kill: "-+",
  attach: "-+",
  subscribe: "++",
  list: "++",
  alive: "++",
  quiesce: "-+",
  whoami: "++",
  [ATTACH_TOKEN_MINT]: "-+",
  declare: "-+",
  undeclare: "-+",
  start: "-+",
  stop: "-+",
  resume: "-+",
  restart: "-+",
  recover: "-+",
  sendMessage: "-+",
  deliveryStatus: "++",
  status: "++",
  identify: "-+",
  capture: "++",
  watch: "++",
  watchResize: "++",
  sessionInspect: "++",
  sessionBind: "-+",
  sessionClear: "-+",
  workspaceList: "++",
  workspaceGet: "++",
  workspaceCreate: "-+",
  workspaceEdit: "-+",
  workspaceDelete: "-+",
  readStyledScreen: "-+",
  seatInfo: "-+",
  seatProcessCheck: "-+",
  signalLeader: "-+",
  waitFor: "-+",
  signalChannel: "-+",
  logOutput: "-+",
  respawn: "-+",
  groupSet: "-+",
  groupStatus: "-+",
  screenState: "-+",
  seatUsage: "-+",
  activityHistory: "-+",
  pipeSpawn: "-+",
  pipeModelSwitches: "-+",
  pipeReport: "-+",
  pipeInput: "-+",
  pipeControl: "-+",
  seatRename: "-+",
  bypassOnFirstLaunch: "-+",
  harnessProfilesCheck: "-+",
  resolveSession: "-+",
  inboxStatus: "-+",
  killEpisode: "-+",
  submitDraft: "-+",
  spawnIsolated: "--",
  isolationStatus: "--",
  isolationReconcile: "--",
  done: "-+",
  result: "-+",
  waitCapacity: "-+",
  builds: "-+",
  subscribeEvents: "++",
  waitMemory: "--",
  fleet: "--",
  fleetMeter: "--",
  fleetCurrent: "--",
  attemptLeases: "--",
  taskSignals: "--",
};

/** The gateway's answers for one verb, one character a grant. */
function answersFor(verb: string): string {
  return (["watch", "control"] as const)
    .map((mode) => {
      if (canForwardWebFrame({ verb, args: { seat: "alpha" } }, mode)) {
        return "+";
      }
      return "-";
    })
    .join("");
}

test("the gateway grants exactly the published watch/control matrix, including extensions", () => {
  const served = [...VERB_NAMES, ...EXTENSION_VERBS];
  expect(Object.fromEntries(served.map((verb) => [verb, answersFor(verb)]))).toEqual(ANSWERS);
});

test("a future verb gains neither grant implicitly", () => {
  expect(answersFor("futureVerb")).toBe("--");
});
