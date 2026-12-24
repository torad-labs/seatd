import { expect, test } from "bun:test";
import { HERE, LAUNCHER, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
import { mayAdopt } from "./acp-carried-launches.policy.ts";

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

test("only a single claim with a checked launcher can adopt; a clear must match the previous launcher", () => {
  const folder = owner();
  const nameless = owner({ session: { id: undefined, launcher: LAUNCHER } });
  const unlaunched = owner({ session: { id: "session-a", launcher: undefined } });
  for (const [label, asked, known, withoutLauncher] of [
    ["resume", RESUMES, true, true],
    ["clear", CLEARED, true, false],
    ["other launch resumes", { ...RESUMES, launcher: OTHER_LAUNCHER }, true, true],
    ["other launch clears", { ...CLEARED, launcher: OTHER_LAUNCHER }, false, false],
    ["unchecked resume", { ...RESUMES, launcher: undefined }, false, false],
    ["unchecked clear", { ...CLEARED, launcher: undefined }, false, false],
    ["wrong resume", { ...RESUMES, resumeId: "session-z" }, false, false],
    ["wrong clear", { ...CLEARED, succeeds: "session-z" }, false, false],
    ["both", { ...CLEARED, resumeId: "session-a" }, false, false],
    ["neither", { ...NOTHING, launcher: LAUNCHER }, false, false],
    ["no claim", NOTHING, false, false],
  ] as const) {
    expect(mayAdopt(folder, asked), label).toBe(known);
    expect(mayAdopt(unlaunched, asked), label).toBe(withoutLauncher);
    expect(mayAdopt(nameless, asked), label).toBe(false);
  }
});

test("the same known pid space is required for adoption, but not the same boot", () => {
  expect(mayAdopt(owner(), { ...RESUMES, pidDomain: "pid:[2]" })).toBe(false);
  expect(mayAdopt(owner(), { ...RESUMES, pidDomain: undefined })).toBe(false);
  const nowhere = owner({ origin: { pidDomain: undefined, bootId: HERE.bootId } });
  expect(mayAdopt(nowhere, { ...RESUMES, pidDomain: undefined })).toBe(false);
  expect(mayAdopt(nowhere, RESUMES)).toBe(false);
  expect(mayAdopt(owner({ origin: { ...HERE, bootId: "boot-0" } }), RESUMES)).toBe(true);
});
