import { afterAll, expect, test } from "bun:test";
import { HERE, LAUNCHER, NO_ONE, OTHER_LAUNCHER, owner } from "./_acp-carried-fixtures.ts";
import { putSessionId } from "./_acp-carried-gate.ts";
import { type CarriedWorld, inCarriedWorld, namesUnder, run, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import { type AskedSession, mayAdopt, originScopeOf } from "./acp-carried-launches.policy.ts";
import { isEveryFieldNamed, namedBy } from "./acp-carried-names.policy.ts";
import { type FolderOwner, type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";

/*
 * What an owner record that gives a field in empty or blank text is evidence of: nothing, whichever field it is. One
 * rule holds for its session's id, its pid space and its boot alike (`isTextOrNone`, `acp-carried-records.policy.ts`):
 * the record is read whole and back as written, and the blank field is known as no value wherever it is asked. It is
 * not a record of another session, so a folder with one still lays claim to the rows it records, and a row it shares
 * with a folder held is nobody's; it is not proof of whose the folder is either, so the folder is never swept, and
 * never taken over on a pid space it does not name. With the real witnesses, hook, shims, leases, shells and the
 * host's own process reads.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const UNRELATED: AskedSession = { ...NO_ONE, resumeId: "session-z", launcher: OTHER_LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const WRITTEN = ownerTextOf(owner());

/** The owner record as it is written, with its session named as `id` says in JSON. */
function namedAs(id: string | null): string {
  return WRITTEN.replace('"id":"session-a"', `"id":${JSON.stringify(id)}`);
}

const BLANKS = [
  { label: "empty text", text: "" },
  { label: "two spaces", text: "  " },
  { label: "a tab and the end of a line", text: "\t\n" },
];

/** The owner record as it is written, with one field of it given as `text`. */
const FIELDS = [
  {
    field: "session",
    put: (text: string): FolderOwner => owner({ session: { id: text, launcher: LAUNCHER } }),
  },
  { field: "pid space", put: (text: string): FolderOwner => owner({ origin: { ...HERE, pidDomain: text } }) },
  { field: "boot", put: (text: string): FolderOwner => owner({ origin: { ...HERE, bootId: text } }) },
];

test("an owner field reads as it was written, and is evidence of identity unless it is blank", () => {
  expect(ownerOf(namedAs("session-b"))?.session.id).toBe("session-b");
  expect(ownerOf(namedAs(" session b "))?.session.id).toBe(" session b ");
  expect(ownerOf(namedAs(null))).toEqual({ ...owner(), session: { id: undefined, launcher: LAUNCHER } });
  expect(isEveryFieldNamed(owner())).toBe(true);
  expect(isEveryFieldNamed(owner({ session: { id: undefined, launcher: LAUNCHER } }))).toBe(true);
  for (const { text, label } of BLANKS) {
    expect(namedBy(text), label).toBeUndefined();
    for (const { field, put } of FIELDS) {
      const said = put(text);
      expect(ownerOf(ownerTextOf(said)), `${field}: ${label}`).toEqual(said);
      expect(isEveryFieldNamed(said), `${field}: ${label}`).toBe(false);
    }
    const pidSpace = { pidDomain: text, bootId: HERE.bootId };
    expect(originScopeOf(pidSpace, pidSpace), label).toBe("unknown");
    expect(mayAdopt(owner({ origin: pidSpace }), { ...ASKED, pidDomain: text }), label).toBe(false);
    const blank = owner({ session: { id: text, launcher: LAUNCHER } });
    expect(mayAdopt(blank, { ...ASKED, resumeId: text, pidDomain: HERE.pidDomain }), label).toBe(false);
    expect(mayAdopt(blank, { ...ASKED, pidDomain: HERE.pidDomain }), label).toBe(false);
  }
});

/** A finished folder on which the owner record can be changed between sweeps. */
async function doneFolder(world: CarriedWorld): Promise<string> {
  const first = world.translator({ session: SESSION });
  const done = first.connect();
  const ended = await world.serve(done, { callId: "call-done", rowId: ROW, command: "echo ready" });
  if ((await ended.exited) !== 0) {
    throw new Error("the folder's command did not end well");
  }
  first.witnesses.closeAll();
  return done.dir;
}

test("an unrelated sweep keeps a finished folder until its session can be identified", async () => {
  await inCarriedWorld(async (world) => {
    const dir = await doneFolder(world);
    const other = world.translator({ session: { id: "session-z", launcher: OTHER_LAUNCHER } });
    for (const { label, text } of BLANKS) {
      putSessionId(dir, text);
      const before = await namesUnder(dir);
      await other.witnesses.takeOver(UNRELATED).swept;
      await other.witnesses.takeOver(UNRELATED).swept;
      expect(await namesUnder(dir), label).toEqual(before);
    }
    putSessionId(dir, "session-q");
    // A lease just given back can be refused for a moment: the sweep is started again until it has removed it.
    await waitFor(
      async (): Promise<boolean> => {
        await other.witnesses.takeOver(UNRELATED).swept;
        return !(await Bun.file(`${dir}/owner.json`).exists());
      },
      "the folder swept",
      (): boolean => false,
    );
    expect(await Bun.file(`${dir}/owner.json`).exists()).toBe(false);
  });
});

/** How the second folder's owner record names its session, whether its row can be read, and what a Stop answers. */
interface Named {
  readonly label: string;
  readonly id: string | null;
  readonly isRowRefused: boolean;
}

const NOBODYS: readonly Named[] = [
  { label: "in empty text", id: "", isRowRefused: false },
  { label: "in two spaces", id: "  ", isRowRefused: false },
  { label: "in empty text, with its row's record unreadable", id: "", isRowRefused: true },
  { label: "in two spaces, with its row's record unreadable", id: "  ", isRowRefused: true },
  { label: "as none", id: null, isRowRefused: false },
];

test("a shared row refuses Stop until its second owner names a different session", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const one = first.connect();
    const two = first.connect();
    const stopped = await world.serve(one, { callId: "call-one", rowId: ROW });
    const other = await world.serve(two, { callId: "call-two", rowId: ROW });
    first.witnesses.closeAll();
    const record = `${two.dir}/rows/${ROW}.json`;
    for (const { label, id, isRowRefused } of NOBODYS) {
      putSessionId(two.dir, id);
      if (isRowRefused) {
        run("chmod", "644", record);
      }
      const next = world.translator({ session: SESSION });
      const { swept } = await taken(next, ASKED, ROW);
      expect(await next.witnesses.carried.stop(ROW), label).toEqual({ outcome: "ambiguous" });
      await swept;
      next.witnesses.closeAll();
      await Bun.sleep(SETTLE_MS);
      expect(isProcessRunning(stopped.pid), label).toBe(true);
      expect(isProcessRunning(other.pid), label).toBe(true);
      if (isRowRefused) {
        run("chmod", "600", record);
      }
    }
    putSessionId(two.dir, "session-z");
    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, ROW);
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await stopped.exited;
    expect(stopped.signalCode).toBe("SIGTERM");
    expect(isProcessRunning(other.pid)).toBe(true);
  });
});
