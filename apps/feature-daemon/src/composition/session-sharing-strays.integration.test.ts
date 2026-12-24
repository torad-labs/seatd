import { expect, test } from "bun:test";
import { withSessionWriters } from "./_session-sharing-world.ts";

/*
 * Whether another seat shares a session, on a host where a process can leave its seat (26-session-identity.md, "Where
 * a process can leave its seat"), over real processes (_session-sharing-world.ts).
 */

test("only a stray of the rival blocks binding: its open files decide which sessions are shared", async () => {
  await withSessionWriters(async (probe) => {
    for (const [beside, canBindChosen, canBindOther] of [
      ["rival only", true, true],
      ["stray", false, true],
      ["unreadable stray", false, false],
      ["hidden outsider", true, true],
    ] as const) {
      expect(await probe(beside), beside).toEqual({ canBindChosen, canBindOther });
    }
  });
});
