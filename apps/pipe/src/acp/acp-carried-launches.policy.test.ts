import { expect, test } from "bun:test";
import { HERE, LAUNCHER, NO_ONE, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
import { mayAdopt, provenanceOf } from "./acp-carried-launches.policy.ts";

/*
 * Which folder a translator that has its lease may keep as its own, row by row. Whether anybody else holds the folder
 * is not asked here: the lease answers that, and a translator without it is never asked. A wrong row here lets one
 * session take, show and stop another's commands. A folder is taken only by a translator whose own launcher was
 * checked, and that was told one thing of the sessions before it.
 */

/** How a starting translator stands to the sessions before it, where it runs. */
type Asked = Parameters<typeof mayAdopt>[1];

const NOTHING: Asked = {
  resumeId: undefined,
  succeeds: undefined,
  launcher: undefined,
  pidDomain: HERE.pidDomain,
};
/** It resumes the folder's session, started by the launcher that ran it, which the host answered for. */
const RESUMES: Asked = { ...NOTHING, resumeId: "session-a", launcher: LAUNCHER };
/** The launcher that ran the folder's session began this one in its place, and started this translator. */
const CLEARED: Asked = { ...NOTHING, succeeds: "session-a", launcher: LAUNCHER };

/*
 * The folder is of `session-a`, run under `LAUNCHER`. Each row is one way a translator can be started beside it.
 */
test.each([
  {
    label: "the translator that resumes its session under the launcher that ran it",
    asked: RESUMES,
    may: true,
  },
  // Desktop started again is another launcher: the session named is the same one, and its launcher was checked.
  {
    label: "one that resumes it under another launcher the host answered for",
    asked: { ...RESUMES, launcher: OTHER_LAUNCHER },
    may: true,
  },
  // The session is named exactly, by a translator nobody that could be checked started: the name alone hands nothing on.
  {
    label: "one that resumes it under no launcher it could check",
    asked: { ...RESUMES, launcher: undefined },
    may: false,
  },
  { label: "one its own launcher began in its place at a clear", asked: CLEARED, may: true },
  // What a launcher says of a session it did not run hands nothing on: another life of the same pid is another.
  {
    label: "one another launcher says succeeds it",
    asked: { ...CLEARED, launcher: OTHER_LAUNCHER },
    may: false,
  },
  {
    label: "one told it succeeds it by no launcher it could check",
    asked: { ...CLEARED, launcher: undefined },
    may: false,
  },
  { label: "one that resumes another session", asked: { ...RESUMES, resumeId: "session-z" }, may: false },
  { label: "one that succeeds another session", asked: { ...CLEARED, succeeds: "session-z" }, may: false },
  // Told two things, it goes on with neither, though each alone would do.
  {
    label: "one that both resumes it and succeeds it",
    asked: { ...CLEARED, resumeId: "session-a" },
    may: false,
  },
  // Started under the same launcher and nothing more, as a translator nested in the session is.
  {
    label: "one of the same launcher that names no session",
    asked: { ...NOTHING, launcher: LAUNCHER },
    may: false,
  },
  { label: "one that says nothing", asked: NOTHING, may: false },
  { label: "one in another pid space", asked: { ...RESUMES, pidDomain: "pid:[2]" }, may: false },
  { label: "one in no known pid space", asked: { ...RESUMES, pidDomain: undefined }, may: false },
] as const)("a folder may be taken by $label: $may", (given) => {
  expect(mayAdopt(owner(), given.asked)).toBe(given.may);
});

test("a folder that names no session is nobody's to take, whatever the translator names", () => {
  const nameless = owner({ session: { id: undefined, launcher: LAUNCHER } });
  expect(mayAdopt(nameless, RESUMES)).toBe(false);
  expect(mayAdopt(nameless, CLEARED)).toBe(false);
  expect(mayAdopt(nameless, { ...NOTHING, launcher: LAUNCHER })).toBe(false);
});

test("a folder whose session ran under no launcher that was checked is taken by a resume under one that is, never by a clear", () => {
  const unlaunched = owner({ session: { id: "session-a", launcher: undefined } });
  expect(mayAdopt(unlaunched, RESUMES)).toBe(true);
  // What the folder lacks is not made up for by the translator lacking it too.
  expect(mayAdopt(unlaunched, { ...RESUMES, launcher: undefined })).toBe(false);
  expect(mayAdopt(unlaunched, CLEARED)).toBe(false);
  expect(mayAdopt(unlaunched, { ...CLEARED, launcher: undefined })).toBe(false);
});

test("a folder whose launches were recorded in no known pid space is never taken, whoever asks", () => {
  const nowhere = owner({ origin: { pidDomain: undefined, bootId: HERE.bootId } });
  expect(mayAdopt(nowhere, { ...RESUMES, pidDomain: undefined })).toBe(false);
  expect(mayAdopt(nowhere, RESUMES)).toBe(false);
});

test("a folder of another boot is taken by its session all the same: what it records is then said to be gone", () => {
  expect(mayAdopt(owner({ origin: { ...HERE, bootId: "boot-0" } }), RESUMES)).toBe(true);
});

/** What a launcher says to the translator it starts, and what it says at a clear. */
type Started = Parameters<typeof provenanceOf>[0];
const SAID: Started["said"] = { launcher: LAUNCHER, succeeds: undefined };
const SAID_AT_CLEAR: Started["said"] = { launcher: LAUNCHER, succeeds: "s-old" };
const BEGINS: Pick<Started, "resume" | "sessionId" | "argv"> = {
  resume: undefined,
  sessionId: "s-new",
  argv: ["--session-id", "s-new"],
};

/*
 * What a translator may take over is decided by what it was started with: its own arguments and one read of the
 * host. Nothing of its environment is an input, so nothing a nested translator inherits can be.
 */
test.each([
  {
    label: "a session begun under a launcher that is alive",
    started: { ...BEGINS, said: SAID, life: "alive" },
    session: { id: "s-new", launcher: LAUNCHER },
    asked: { ...NO_ONE, launcher: LAUNCHER },
  },
  {
    label: "a session resumed",
    started: {
      resume: "s-old",
      sessionId: undefined,
      argv: ["--resume", "s-old"],
      said: SAID,
      life: "alive",
    },
    session: { id: "s-old", launcher: LAUNCHER },
    asked: { ...NO_ONE, resumeId: "s-old", launcher: LAUNCHER },
  },
  {
    // A fork is another session: what the session it names left running is not its own.
    label: "a session forked from another",
    started: {
      resume: "s-old",
      sessionId: "s-fork",
      argv: ["--resume=s-old", "--fork-session"],
      said: SAID,
      life: "alive",
    },
    session: { id: "s-fork", launcher: LAUNCHER },
    asked: { ...NO_ONE, launcher: LAUNCHER },
  },
  {
    // Told two things that cannot both hold: a fork begins a session of its own, and takes no other's place.
    label: "a session forked from the one its launcher says it succeeds",
    started: {
      resume: "s-old",
      sessionId: "s-fork",
      argv: ["--resume=s-old", "--fork-session", "--session-id=s-fork"],
      said: { launcher: LAUNCHER, succeeds: "s-old" },
      life: "alive",
    },
    session: { id: "s-fork", launcher: LAUNCHER },
    asked: { ...NO_ONE, launcher: LAUNCHER },
  },
  {
    // It runs the session its last resume names, as `claude` would; which of the two it goes on with is not guessed.
    label: "a session resumed by two different ids",
    started: {
      resume: "s-other",
      sessionId: undefined,
      argv: ["--resume=s-old", "--resume=s-other"],
      said: SAID,
      life: "alive",
    },
    session: { id: "s-other", launcher: LAUNCHER },
    asked: { ...NO_ONE, launcher: LAUNCHER },
  },
  {
    label: "a session resumed by the same id said twice",
    started: {
      resume: "s-old",
      sessionId: undefined,
      argv: ["--resume=s-old", "--resume", "s-old"],
      said: SAID,
      life: "alive",
    },
    session: { id: "s-old", launcher: LAUNCHER },
    asked: { ...NO_ONE, resumeId: "s-old", launcher: LAUNCHER },
  },
  {
    // The resume is kept as it was said; with no launcher checked it hands nothing on (`mayAdopt`).
    label: "a session resumed under a launcher the host did not answer for",
    started: {
      resume: "s-old",
      sessionId: undefined,
      argv: ["--resume", "s-old"],
      said: SAID,
      life: "unread",
    },
    session: { id: "s-old", launcher: undefined },
    asked: { ...NO_ONE, resumeId: "s-old" },
  },
  {
    label: "a session begun in place of another at a clear",
    started: { ...BEGINS, said: SAID_AT_CLEAR, life: "alive" },
    session: { id: "s-new", launcher: LAUNCHER },
    asked: { ...NO_ONE, succeeds: "s-old", launcher: LAUNCHER },
  },
  {
    // The launcher's word is kept as it was said; with no launcher checked it hands nothing on (`mayAdopt`).
    label: "a clear whose launcher is another life of its pid by now",
    started: { ...BEGINS, said: SAID_AT_CLEAR, life: "gone" },
    session: { id: "s-new", launcher: undefined },
    asked: { ...NO_ONE, succeeds: "s-old" },
  },
  {
    label: "a clear whose launcher the host did not answer for",
    started: { ...BEGINS, said: SAID_AT_CLEAR, life: "unread" },
    session: { id: "s-new", launcher: undefined },
    asked: { ...NO_ONE, succeeds: "s-old" },
  },
  {
    // As a translator nested in another session is started: by no launcher, with that session's whole environment.
    label: "a session begun with nothing said by any launcher",
    started: { ...BEGINS, said: {}, life: undefined },
    session: { id: "s-new", launcher: undefined },
    asked: NO_ONE,
  },
] as const)("$label runs its own session and stands to the ones before it as it was told", (given) => {
  expect(provenanceOf(given.started)).toEqual({ session: given.session, asked: given.asked });
});

test("a translator started with nothing said by a launcher takes no folder, whatever session's environment it has", () => {
  const { asked } = provenanceOf({ ...BEGINS, said: {}, life: undefined });
  expect(mayAdopt(owner(), { ...asked, pidDomain: HERE.pidDomain })).toBe(false);
});
