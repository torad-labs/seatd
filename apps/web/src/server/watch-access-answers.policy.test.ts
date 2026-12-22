import { describe, expect, test } from "bun:test";
import { VERB_NAMES, verbSpecOf } from "@seatd/protocol/verbs";
import { ATTACH_TOKEN_MINT } from "@seatd/protocol/verbs-session";
import { canForwardWebFrame } from "./watch-access.policy.ts";

/** The verbs the daemon's own extensions serve, which reach the gateway by name alone. */
const EXTENSION_VERBS: readonly string[] = ["fleet", "fleetMeter", "attemptLeases", "taskSignals"];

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

describe("what the gateway forwards for each verb, by grant", () => {
  test("every verb the daemon serves has a recorded answer, and no answer names a verb it does not serve", () => {
    expect(new Set([...VERB_NAMES, ...EXTENSION_VERBS])).toEqual(new Set(Object.keys(ANSWERS)));
  });

  test.each(Object.entries(ANSWERS))("%s is forwarded under watch and control as %s", (verb, answers) => {
    expect(answersFor(verb)).toBe(answers);
  });

  // Under a control grant this frame went on to the daemon, which answered it as an unknown verb, until access
  // moved into the verb table. The gateway now refuses it itself.
  test("a name neither the table nor an extension holds is forwarded under neither grant", () => {
    expect(answersFor("futureVerb")).toBe("--");
  });
});

/** What a row's web access says the gateway forwards, under a watch grant and then a control grant. */
const FORWARDED_BY_ACCESS = { watch: "++", control: "-+", never: "--" } as const;

describe("the gateway forwards a verb by the verb's own row, and by nothing else", () => {
  test.each(VERB_NAMES)("%s is forwarded as its row's access says", (verb) => {
    expect(answersFor(verb)).toBe(FORWARDED_BY_ACCESS[verbSpecOf(verb).access.web]);
  });

  test("a name the table does not hold, an extension's verb or one not yet written, is forwarded under neither grant", () => {
    for (const verb of [...EXTENSION_VERBS, "futureVerb"]) {
      expect(answersFor(verb)).toBe("--");
    }
  });
});
