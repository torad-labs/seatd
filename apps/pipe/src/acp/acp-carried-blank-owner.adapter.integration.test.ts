import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE, owner } from "./_acp-carried-fixtures.ts";
import { putSessionId } from "./_acp-carried-gate.ts";
import { inCarriedWorld, run, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";

/*
 * What an owner record that names its session in empty or blank text is evidence of: nothing. It is not a record of
 * another session, so a folder with one still lays claim to the rows it records, and a row it shares with a folder
 * held is nobody's. With the real witnesses, hook, shims, leases, shells and the host's own process reads.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const WRITTEN = ownerTextOf(owner());

/** The owner record as it is written, with its session named as `id` says in JSON. */
function namedAs(id: string | null): string {
  return WRITTEN.replace('"id":"session-a"', `"id":${JSON.stringify(id)}`);
}

test.each([
  { label: "empty text", id: "" },
  { label: "two spaces", id: "  " },
  { label: "a tab and the end of a line", id: "\t\n" },
])("an owner record that names its session in $label is not read as an owner record at all", ({ id }) => {
  expect(namedAs(id)).not.toBe(WRITTEN);
  expect(ownerOf(namedAs(id))).toBeUndefined();
});

test("an owner record that names its session in words, or says it has none, reads as what it says", () => {
  expect(ownerOf(namedAs("session-b"))?.session.id).toBe("session-b");
  expect(ownerOf(namedAs(" session b "))?.session.id).toBe(" session b ");
  expect(ownerOf(namedAs(null))).toEqual({ ...owner(), session: { id: undefined, launcher: LAUNCHER } });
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

test.each(NOBODYS)(
  "a row id that two folders of one session record is nobody's when the second's owner record names its session $label: its Stop is refused, and neither command is signalled",
  async ({ id, isRowRefused }) => {
    await inCarriedWorld(async (world) => {
      const first = world.translator({ session: SESSION });
      const one = first.connect();
      const two = first.connect();
      const shells = [
        await world.serve(one, { callId: "call-one", rowId: ROW }),
        await world.serve(two, { callId: "call-two", rowId: ROW }),
      ];
      first.witnesses.closeAll();
      putSessionId(two.dir, id);
      if (isRowRefused) {
        run("chmod", "644", `${two.dir}/rows/${ROW}.json`);
      }
      const next = world.translator({ session: SESSION });
      await taken(next, ASKED, ROW);
      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      await Bun.sleep(SETTLE_MS);
      expect(shells.map((shell) => isProcessRunning(shell.pid))).toEqual([true, true]);
    });
  },
);

test("a row id that a folder of another session records too, named in words, is this session's own: its Stop ends its command, and the other runs on", async () => {
  await inCarriedWorld(async (world) => {
    const first = world.translator({ session: SESSION });
    const one = first.connect();
    const two = first.connect();
    const stopped = await world.serve(one, { callId: "call-one", rowId: ROW });
    const other = await world.serve(two, { callId: "call-two", rowId: ROW });
    first.witnesses.closeAll();
    putSessionId(two.dir, "session-z");
    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, ROW);
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await stopped.exited;
    expect(stopped.signalCode).toBe("SIGTERM");
    expect(isProcessRunning(other.pid)).toBe(true);
  });
});
