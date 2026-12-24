import { expect, test } from "bun:test";
import { HERE, LAUNCHER, NO_ONE, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
import { mayAdopt, provenanceOf, refusedSuccessionOf } from "./acp-carried-launches.policy.ts";

/*
 * What a translator takes of the session before it by how it was started, from its own arguments and one read of the
 * host for its launcher, through to whether the folder is its to take. A translator takes a session's commands, and
 * the right to stop them, only when its launcher was checked and it was told one thing of that session. The same
 * starts between real translators and real commands are `acp-succession.adapter.integration.test.ts`.
 */

type Started = Parameters<typeof provenanceOf>[0];
const SAID: Started["said"] = { launcher: LAUNCHER, succeeds: undefined };
const SAID_AT_CLEAR: Started["said"] = { launcher: LAUNCHER, succeeds: "s-old" };
const BEGINS: Pick<Started, "resume" | "sessionId" | "argv"> = {
  resume: undefined,
  sessionId: "s-new",
  argv: ["--session-id", "s-new"],
};

/** The folder is of `session-a`, run under `LAUNCHER`: what a translator started beside it takes, by how it started. */
const RESUMES_IT: Pick<Started, "resume" | "sessionId" | "argv"> = {
  resume: "session-a",
  sessionId: undefined,
  argv: ["--resume", "session-a"],
};

const CLEAR: Started["said"] = { launcher: LAUNCHER, succeeds: "session-a", unsettled: [] };
const FORK = {
  resume: "session-a",
  sessionId: "session-f",
  argv: ["--resume", "session-a", "--fork-session"],
};

const GONE = "the launcher it was told of is no such process any more";
const UNREAD = "the host did not answer for the launcher it was told of";
const CONTESTED = "it was told to resume more than one session";
const UNUSABLE = "it was told to resume a session and was given none that can be read";
const FORK_CLEAR = "it forks a session and was told it succeeds one";
const UNSETTLED =
  "its launcher gave --agy-succeeds empty, more than one way, or in no words that can be read";

type Claim = Pick<ReturnType<typeof provenanceOf>["asked"], "resumeId" | "succeeds">;

const OLD: Omit<Started, "life"> = {
  resume: "s-old",
  sessionId: undefined,
  said: SAID,
  argv: ["--resume", "s-old"],
};
const OLD_FORK = { resume: "s-old", sessionId: "s-fork", argv: ["--resume=s-old", "--fork-session"] };
const UNSETTLED_CLEAR: Started["said"] = { launcher: LAUNCHER, unsettled: ["--agy-succeeds"] };
const RESUME_A = { resumeId: "session-a" };
const SUCCEEDS_OLD = { succeeds: "s-old" };
const BOTH = "it was told both to resume a session and that it succeeds one";
const UNSETTLED_BOTH =
  "its launcher gave --agy-launcher and --agy-succeeds empty, more than one way, or in no words that can be read";

type StartCase = readonly [
  start: Started,
  recordedId: string | undefined,
  claim: Partial<Claim>,
  canTake: boolean,
  reason: string | undefined,
];

const STARTS: readonly StartCase[] = [
  // The two legitimate paths to session-a: a clear under the same launcher, or a verified resume.
  [{ ...BEGINS, said: SAID, life: "alive" }, "s-new", {}, false, undefined],
  [{ ...BEGINS, said: {}, life: undefined }, "s-new", {}, false, undefined],
  [{ ...BEGINS, said: CLEAR, life: "alive" }, "s-new", { succeeds: "session-a" }, true, undefined],
  [{ ...BEGINS, said: SAID_AT_CLEAR, life: "alive" }, "s-new", SUCCEEDS_OLD, false, undefined],
  [{ ...BEGINS, said: SAID_AT_CLEAR, life: "gone" }, "s-new", SUCCEEDS_OLD, false, GONE],
  [{ ...BEGINS, said: SAID_AT_CLEAR, life: "unread" }, "s-new", SUCCEEDS_OLD, false, UNREAD],
  [
    { ...RESUMES_IT, said: { launcher: OTHER_LAUNCHER }, life: "alive" },
    "session-a",
    RESUME_A,
    true,
    undefined,
  ],
  [
    { ...RESUMES_IT, said: {}, life: undefined },
    "session-a",
    RESUME_A,
    false,
    "no launcher said which process it is",
  ],
  [{ ...RESUMES_IT, said: { launcher: LAUNCHER }, life: "gone" }, "session-a", RESUME_A, false, GONE],
  [{ ...RESUMES_IT, said: { launcher: LAUNCHER }, life: "unread" }, "session-a", RESUME_A, false, UNREAD],
  // Repeating a resume is fine. A conflict keeps the final id but removes the entire claim.
  [{ ...OLD, life: "alive" }, "s-old", { resumeId: "s-old" }, false, undefined],
  [
    { ...OLD, life: "alive", argv: ["--resume=s-old", "--resume", "s-old"] },
    "s-old",
    { resumeId: "s-old" },
    false,
    undefined,
  ],
  [{ ...OLD, life: "unread" }, "s-old", { resumeId: "s-old" }, false, UNREAD],
  [
    { ...OLD, life: "alive", resume: "s-other", argv: ["--resume=s-old", "--resume=s-other"] },
    "s-other",
    {},
    false,
    CONTESTED,
  ],
  [
    {
      ...RESUMES_IT,
      life: "alive",
      argv: ["--resume=session-z", "--resume=session-a"],
      said: { launcher: LAUNCHER },
    },
    "session-a",
    {},
    false,
    CONTESTED,
  ],
  [
    {
      ...RESUMES_IT,
      resume: "session-z",
      life: "alive",
      argv: ["--resume=session-a", "--resume=session-z"],
      said: { launcher: LAUNCHER },
    },
    "session-z",
    {},
    false,
    CONTESTED,
  ],
  [
    {
      ...RESUMES_IT,
      resume: "session-z",
      life: "alive",
      argv: ["--resume=session-y", "--resume=session-z"],
      said: { launcher: LAUNCHER, succeeds: "session-a" },
    },
    "session-z",
    {},
    false,
    CONTESTED,
  ],
  [
    {
      ...RESUMES_IT,
      resume: undefined,
      life: "alive",
      argv: ["--resume=session-a", "--resume="],
      said: { launcher: LAUNCHER },
    },
    undefined,
    {},
    false,
    CONTESTED,
  ],
  [
    { ...BEGINS, argv: [...BEGINS.argv, "--resume"], said: CLEAR, life: "alive" },
    "s-new",
    {},
    false,
    UNUSABLE,
  ],
  [
    { ...BEGINS, argv: [...BEGINS.argv, "--resume="], said: CLEAR, life: "alive" },
    "s-new",
    {},
    false,
    UNUSABLE,
  ],
  [
    { ...BEGINS, argv: [...BEGINS.argv, "--resume"], said: SAID_AT_CLEAR, life: "alive" },
    "s-new",
    {},
    false,
    UNUSABLE,
  ],
  [{ ...OLD, resume: undefined, argv: ["--resume="], life: "alive" }, undefined, {}, false, UNUSABLE],
  [
    { ...RESUMES_IT, said: SAID_AT_CLEAR, life: "alive" },
    "session-a",
    { ...RESUME_A, ...SUCCEEDS_OLD },
    false,
    BOTH,
  ],
  // A fork keeps the new id, never a predecessor. Unsettled flags outrank all other refusals.
  [{ ...OLD_FORK, said: SAID, life: "alive" }, "s-fork", {}, false, undefined],
  [
    { ...OLD_FORK, argv: [...OLD_FORK.argv, "--session-id=s-fork"], said: SAID_AT_CLEAR, life: "alive" },
    "s-fork",
    {},
    false,
    FORK_CLEAR,
  ],
  [{ ...FORK, said: SAID, life: "alive" }, "session-f", {}, false, undefined],
  [
    { ...FORK, said: { launcher: LAUNCHER, succeeds: "session-a" }, life: "alive" },
    "session-f",
    {},
    false,
    FORK_CLEAR,
  ],
  [
    {
      ...FORK,
      argv: [...FORK.argv, "--session-id", "session-f"],
      said: { launcher: LAUNCHER, succeeds: "session-a" },
      life: "alive",
    },
    "session-f",
    {},
    false,
    FORK_CLEAR,
  ],
  [{ ...RESUMES_IT, said: UNSETTLED_CLEAR, life: "alive" }, "session-a", {}, false, UNSETTLED],
  [{ ...BEGINS, said: UNSETTLED_CLEAR, life: "alive" }, "s-new", {}, false, UNSETTLED],
  [
    { ...FORK, said: { unsettled: ["--agy-launcher", "--agy-succeeds"] }, life: undefined },
    "session-f",
    {},
    false,
    UNSETTLED_BOTH,
  ],
];

test("only unambiguous, verified claims transfer the predecessor, and refusals name no private value", () => {
  for (const [started, id, claim, canTake, reason] of STARTS) {
    const label = JSON.stringify(started);
    let launcher: Started["said"]["launcher"];
    if (started.life === "alive") {
      ({ launcher } = started.said);
    }
    const found = provenanceOf(started);
    expect(found, label).toEqual({ session: { id, launcher }, asked: { ...NO_ONE, launcher, ...claim } });
    expect(mayAdopt(owner(), { ...found.asked, pidDomain: HERE.pidDomain }), label).toBe(canTake);
    const refusal = refusedSuccessionOf(started);
    expect(refusal, label).toBe(reason);
    const identities = ["session-", "s-old", "s-new", String(LAUNCHER.pid), LAUNCHER.start];
    expect(
      identities.filter((value) => refusal?.includes(value)),
      label,
    ).toEqual([]);
  }
});
