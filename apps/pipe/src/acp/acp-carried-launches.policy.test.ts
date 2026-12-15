import { expect, test } from "bun:test";
import { HERE, HOST_SESSION, OTHER_HOST_SESSION, owner } from "./_acp-carried-fixtures.ts";
import { mayAdopt, sessionIdsOf } from "./acp-carried-launches.policy.ts";

/*
 * Which folder a translator that has its lease may keep as its own, row by row. Whether anybody else holds the folder
 * is not asked here: the lease answers that, and a translator without it is never asked. A wrong row here lets one
 * session take, show and stop another's commands.
 */

/** The session a starting translator asks for, where it runs. */
type Asked = Parameters<typeof mayAdopt>[1];

const RESUMES: Asked = { resumeId: "session-a", hostSessionId: undefined, pidDomain: HERE.pidDomain };
const SAME_DESKTOP: Asked = { resumeId: undefined, hostSessionId: HOST_SESSION, pidDomain: HERE.pidDomain };
const UNRELATED: Asked = {
  resumeId: "session-z",
  hostSessionId: OTHER_HOST_SESSION,
  pidDomain: HERE.pidDomain,
};
const NAMELESS: Asked = { resumeId: undefined, hostSessionId: undefined, pidDomain: HERE.pidDomain };

test.each([
  { label: "the translator that resumes its session", asked: RESUMES, may: true },
  { label: "a translator of the same Desktop session", asked: SAME_DESKTOP, may: true },
  // A folder nobody holds still goes only to its own session.
  { label: "a translator of another session", asked: UNRELATED, may: false },
  { label: "a translator that names no session", asked: NAMELESS, may: false },
  { label: "one in another pid space", asked: { ...RESUMES, pidDomain: "pid:[2]" }, may: false },
  { label: "one in no known pid space", asked: { ...RESUMES, pidDomain: undefined }, may: false },
] as const)("a folder may be taken by $label: $may", (given) => {
  expect(mayAdopt(owner(), given.asked)).toBe(given.may);
});

test("a folder whose launches were recorded in no known pid space is never taken, whoever asks", () => {
  const nowhere = owner({ origin: { pidDomain: undefined, bootId: HERE.bootId } });
  expect(mayAdopt(nowhere, { ...RESUMES, pidDomain: undefined })).toBe(false);
  expect(mayAdopt(nowhere, RESUMES)).toBe(false);
});

test("a folder of another boot is taken by its session all the same: what it records is then said to be gone", () => {
  expect(mayAdopt(owner({ origin: { ...HERE, bootId: "boot-0" } }), RESUMES)).toBe(true);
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
