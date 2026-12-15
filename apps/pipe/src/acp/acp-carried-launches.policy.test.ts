import { expect, test } from "bun:test";
import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import {
  EPOCH,
  HERE,
  HOST_SESSION,
  holder,
  OTHER_HOST_SESSION,
  owner,
  running,
  START,
} from "./_acp-carried-fixtures.ts";
import { holderStateOf, mayAdopt, sessionIdsOf } from "./acp-carried-launches.policy.ts";

/*
 * Who holds a launch witness's folder that outlived its connection, and who may take it, row by row. A wrong row here
 * lets one session take, show and stop another's commands, or takes a folder from a translator that still runs.
 */

const ABSENT: Read<ProcessIdentity> = { kind: "absent" };
const UNREADABLE: Read<ProcessIdentity> = { kind: "unreadable", reason: "refused" };

test.each([
  { label: "this translator", holder: holder({ epoch: EPOCH }), read: ABSENT, state: "mine" },
  {
    label: "one in no known pid space",
    holder: holder({ pidDomain: undefined }),
    read: ABSENT,
    state: "unknown",
  },
  {
    label: "one in another pid space",
    holder: holder({ pidDomain: "pid:[2]" }),
    read: ABSENT,
    state: "unknown",
  },
  { label: "one of another boot", holder: holder({ bootId: "boot-0" }), read: running(START), state: "dead" },
  { label: "one whose process cannot be read", holder: holder(), read: UNREADABLE, state: "unknown" },
  { label: "one where no process is read at all", holder: holder(), read: undefined, state: "unknown" },
  { label: "one whose pid no process has", holder: holder(), read: ABSENT, state: "dead" },
  { label: "one whose pid another life has", holder: holder(), read: running("48211938"), state: "dead" },
  { label: "one whose very life still runs", holder: holder(), read: running(START), state: "alive" },
  {
    label: "one of a boot nothing names, whose very life still runs",
    holder: holder({ bootId: undefined }),
    read: running(START),
    state: "alive",
  },
] as const)("a folder held by $label is $state", (given) => {
  expect(
    holderStateOf(
      given.holder,
      { epoch: EPOCH, ...HERE },
      (): Read<ProcessIdentity> | undefined => given.read,
    ),
  ).toBe(given.state);
});

/** The session a starting translator asks for, where it runs. */
type Asked = Parameters<typeof mayAdopt>[2];

const RESUMES: Asked = { resumeId: "session-a", hostSessionId: undefined, pidDomain: HERE.pidDomain };
const SAME_DESKTOP: Asked = { resumeId: undefined, hostSessionId: HOST_SESSION, pidDomain: HERE.pidDomain };
const UNRELATED: Asked = {
  resumeId: "session-z",
  hostSessionId: OTHER_HOST_SESSION,
  pidDomain: HERE.pidDomain,
};
const NAMELESS: Asked = { resumeId: undefined, hostSessionId: undefined, pidDomain: HERE.pidDomain };

test.each([
  { state: "dead", isReleased: false, asked: RESUMES, may: true },
  { state: "dead", isReleased: false, asked: SAME_DESKTOP, may: true },
  { state: "alive", isReleased: true, asked: RESUMES, may: true },
  { state: "unknown", isReleased: true, asked: SAME_DESKTOP, may: true },
  // A holder that still runs and has not let go keeps its folder, whoever asks.
  { state: "alive", isReleased: false, asked: RESUMES, may: false },
  { state: "unknown", isReleased: false, asked: RESUMES, may: false },
  { state: "mine", isReleased: true, asked: RESUMES, may: false },
  // A folder nobody holds still goes only to its own session.
  { state: "dead", isReleased: true, asked: UNRELATED, may: false },
  { state: "dead", isReleased: true, asked: NAMELESS, may: false },
  { state: "dead", isReleased: true, asked: { ...RESUMES, pidDomain: "pid:[2]" }, may: false },
  { state: "dead", isReleased: true, asked: { ...RESUMES, pidDomain: undefined }, may: false },
] as const)("a folder whose holder is $state (released: $isReleased) may be taken: $may", (given) => {
  expect(mayAdopt(owner({ isReleased: given.isReleased }), given.state, given.asked)).toBe(given.may);
});

test("a folder of no known pid space is never taken, whoever its holder was", () => {
  const nowhere = owner({ holder: holder({ pidDomain: undefined }), isReleased: true });
  expect(mayAdopt(nowhere, "dead", { ...RESUMES, pidDomain: undefined })).toBe(false);
});

test.each([
  {
    label: "a session begun",
    launch: {
      resume: undefined,
      sessionId: "s-new",
      argv: ["--session-id", "s-new"],
      hostSessionId: HOST_SESSION,
    },
    ids: { runs: "s-new", resumes: undefined, hostSessionId: HOST_SESSION },
  },
  {
    label: "a session resumed",
    launch: { resume: "s-old", sessionId: undefined, argv: ["--resume", "s-old"], hostSessionId: undefined },
    ids: { runs: "s-old", resumes: "s-old", hostSessionId: undefined },
  },
  {
    // A fork is another session: what the session it names left running is not its own.
    label: "a session forked from another",
    launch: {
      resume: "s-old",
      sessionId: "s-fork",
      argv: ["--resume=s-old", "--fork-session"],
      hostSessionId: HOST_SESSION,
    },
    ids: { runs: "s-fork", resumes: undefined, hostSessionId: HOST_SESSION },
  },
  {
    label: "an id that is not one of Desktop's",
    launch: { resume: undefined, sessionId: "s-new", argv: [], hostSessionId: "seat-7" },
    ids: { runs: "s-new", resumes: undefined, hostSessionId: undefined },
  },
])("the ids of $label are what it runs, what it may take over from, and Desktop's own", (given) => {
  expect(sessionIdsOf(given.launch)).toEqual(given.ids);
});
