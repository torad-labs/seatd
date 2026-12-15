import { expect, test } from "bun:test";
import { HERE, LAUNCHER, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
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

test.each([
  {
    label: "resumes its session under another launcher the host answers for",
    started: { ...RESUMES_IT, said: { launcher: OTHER_LAUNCHER }, life: "alive" },
    may: true,
  },
  {
    label: "resumes its session with nothing said by any launcher",
    started: { ...RESUMES_IT, said: {}, life: undefined },
    may: false,
  },
  {
    label: "resumes its session under a launcher that is no such process any more",
    started: { ...RESUMES_IT, said: { launcher: LAUNCHER }, life: "gone" },
    may: false,
  },
  {
    label: "resumes its session under a launcher the host did not answer for",
    started: { ...RESUMES_IT, said: { launcher: LAUNCHER }, life: "unread" },
    may: false,
  },
  {
    label: "forks from its session, and is told by its own launcher that it succeeds it",
    started: {
      resume: "session-a",
      sessionId: "session-f",
      argv: ["--resume", "session-a", "--fork-session", "--session-id", "session-f"],
      said: { launcher: LAUNCHER, succeeds: "session-a" },
      life: "alive",
    },
    may: false,
  },
  {
    label: "resumes two different sessions, its session the last named",
    started: {
      resume: "session-a",
      sessionId: undefined,
      argv: ["--resume=session-z", "--resume=session-a"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
    may: false,
  },
  {
    label: "resumes two different sessions, its session the first named",
    started: {
      resume: "session-z",
      sessionId: undefined,
      argv: ["--resume=session-a", "--resume=session-z"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
    may: false,
  },
  {
    label: "resumes two different sessions and is told by its own launcher that it succeeds its session",
    started: {
      resume: "session-z",
      sessionId: undefined,
      argv: ["--resume=session-y", "--resume=session-z"],
      said: { launcher: LAUNCHER, succeeds: "session-a" },
      life: "alive",
    },
    may: false,
  },
] as const)("a translator that $label may take the folder: $may", ({ started, may }) => {
  const { asked } = provenanceOf(started);
  expect(mayAdopt(owner(), { ...asked, pidDomain: HERE.pidDomain })).toBe(may);
});

/*
 * What a translator that takes nothing over says of it, once, in its log. A person whose command is then shown as
 * held elsewhere finds the reason there; a translator that was told of no session before it has nothing to say.
 */
test.each([
  { label: "begins a session", started: { ...BEGINS, said: SAID, life: "alive" }, says: undefined },
  {
    label: "begins a session with nothing said by any launcher",
    started: { ...BEGINS, said: {}, life: undefined },
    says: undefined,
  },
  {
    label: "resumes a session under a launcher the host answers for",
    started: { ...RESUMES_IT, said: { launcher: OTHER_LAUNCHER }, life: "alive" },
    says: undefined,
  },
  {
    label: "forks a session",
    started: {
      resume: "session-a",
      sessionId: "session-f",
      argv: ["--resume", "session-a", "--fork-session"],
      said: SAID,
      life: "alive",
    },
    says: undefined,
  },
  {
    label: "resumes a session with nothing said by any launcher",
    started: { ...RESUMES_IT, said: {}, life: undefined },
    says: "no launcher said which process it is",
  },
  {
    label: "resumes a session under a launcher that is no such process any more",
    started: { ...RESUMES_IT, said: { launcher: LAUNCHER }, life: "gone" },
    says: "the launcher it was told of is no such process any more",
  },
  {
    label: "succeeds a session under a launcher the host did not answer for",
    started: { ...BEGINS, said: SAID_AT_CLEAR, life: "unread" },
    says: "the host did not answer for the launcher it was told of",
  },
  {
    label: "forks a session it is told it succeeds",
    started: {
      resume: "session-a",
      sessionId: "session-f",
      argv: ["--resume", "session-a", "--fork-session"],
      said: { launcher: LAUNCHER, succeeds: "session-a" },
      life: "alive",
    },
    says: "it forks a session and was told it succeeds one",
  },
  {
    label: "resumes two different sessions",
    started: {
      resume: "session-a",
      sessionId: undefined,
      argv: ["--resume=session-z", "--resume=session-a"],
      said: { launcher: LAUNCHER },
      life: "alive",
    },
    says: "it was told to resume more than one session",
  },
] as const)("a translator that $label says why it takes nothing over: $says", ({ started, says }) => {
  expect(refusedSuccessionOf(started)).toBe(says);
});
