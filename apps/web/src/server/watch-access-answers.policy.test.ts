import { expect, test } from "bun:test";
import { VERB_NAMES } from "@seatd/protocol/verbs";
import { ATTACH_TOKEN_MINT } from "@seatd/protocol/verbs-session";
import { canForwardWebFrame } from "./watch-access.policy.ts";

/**
 * What the gateway forwards to the daemon from a browser, for each verb: `+` when it forwards the frame and `-`
 * when it refuses it, for a watch grant and then a control grant. Every core verb has a row.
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
  pipeSpawn: "--",
  pipeModelSwitches: "-+",
  pipeReport: "--",
  pipeInput: "--",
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

test("the gateway grants exactly the published watch/control matrix", () => {
  expect(Object.fromEntries(VERB_NAMES.map((verb) => [verb, answersFor(verb)]))).toEqual(ANSWERS);
});

test("a verb outside the core table gains neither grant implicitly", () => {
  expect(answersFor("futureVerb")).toBe("--");
});
