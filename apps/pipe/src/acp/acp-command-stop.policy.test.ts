import { expect, test } from "bun:test";
import type { ProcessFact, Read } from "@seatd/host/process-facts.port";
import { type ProcessStart, parseProcessStart } from "@seatd/host/process-start";
import { type WitnessedLaunch, witnessedGroupOf } from "./acp-command-stop.policy.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";

/*
 * What a stop may conclude about a witnessed launch's process group, row by row: every reading of the recorded pid
 * and what it allows. Only `live` is ever signalled, and no reading of the pid ever says a command has ended: that
 * is the system's to say of the group, in one answer alone (`ProcessSignals.groupPresenceOf`, @seatd/host).
 */

const PID = 4242;
const OTHER_GROUP = 77;
const TICKS = "48211937";
const CTIME = "Sat Nov 21 16:22:33 2026";

function startOf(text: string): ProcessStart {
  const start = parseProcessStart(text);
  if (start === undefined) {
    throw new Error(`${text} is not a process start`);
  }
  return start;
}

function factOf(start: string, group: number): Read<ProcessFact> {
  return {
    kind: "known",
    value: {
      pid: PID,
      start: startOf(start),
      parent: 1,
      terminal: 0,
      group,
      foregroundGroup: 0,
      isSessionLeader: false,
      run: "sleeping",
      cpuTicks: 0,
      command: "sh",
    },
  };
}

const ABSENT: Read<never> = { kind: "absent" };
const REFUSED: Read<never> = { kind: "unreadable", reason: "the host did not answer" };
const NO_ONE_LIFE = "its start was not recorded in the form that names one life of a pid on this host";
const OWN: WitnessedLaunch = { pid: PID, start: TICKS, form: "ticks" };
const TO_THE_SECOND: WitnessedLaunch = { pid: PID, start: CTIME, form: "ctime" };

const NOT_THIS_HOST = "the boot or the pid space its launch was recorded in is not known to be this host's";

test("only the recorded lifetime still leading its own group is live", () => {
  const group = (fact: Read<ProcessFact>): ReturnType<typeof witnessedGroupOf> =>
    witnessedGroupOf(OWN, { fact, ownForm: "ticks", scope: "same" });

  expect(group(factOf(TICKS, PID))).toEqual({ kind: "live", pgid: PID });
  expect(group(factOf(TICKS, OTHER_GROUP))).toEqual({
    kind: "unverified",
    reason: "the witnessed shell does not lead a process group of its own",
  });
  expect(group(factOf("48211938", PID))).toEqual({ kind: "leaderless", pgid: PID, why: "replaced" });
  expect(group(ABSENT)).toEqual({ kind: "leaderless", pgid: PID, why: "absent" });
  expect(group(REFUSED)).toEqual({ kind: "unverified", reason: "the host did not answer" });
});

test("neither a matching nor an absent pid is evidence outside the recorded boot and pid space", () => {
  for (const scope of ["unknown", "rebooted"] as const) {
    for (const fact of [factOf(TICKS, PID), ABSENT]) {
      expect(witnessedGroupOf(OWN, { fact, ownForm: "ticks", scope }), `${scope}: ${fact.kind}`).toEqual({
        kind: "unverified",
        reason: NOT_THIS_HOST,
      });
    }
  }
});

test("the start must identify one lifetime in this host's units even if the pid is absent", () => {
  const foreign: WitnessedLaunch = { ...OWN, form: "micros" };
  const starts: readonly [WitnessedLaunch, ArrivalForm | undefined, Read<ProcessFact>][] = [
    [TO_THE_SECOND, "ticks", factOf(TICKS, PID)],
    [TO_THE_SECOND, "micros", ABSENT],
    [foreign, "ticks", factOf(TICKS, PID)],
    [foreign, "ticks", ABSENT],
    [OWN, undefined, factOf(TICKS, PID)],
    [OWN, undefined, ABSENT],
  ];
  for (const [launch, ownForm, fact] of starts) {
    const group = witnessedGroupOf(launch, { fact, ownForm, scope: "same" });
    expect(group, `${launch.form} on ${ownForm}: ${fact.kind}`).toEqual({
      kind: "unverified",
      reason: NO_ONE_LIFE,
    });
  }
});
