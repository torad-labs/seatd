import { expect, test } from "bun:test";
import { bindableBeside } from "./_session-sharing-world.ts";

/*
 * Whether another seat shares a session, on a host where a process can leave its seat (26-session-identity.md, "Where
 * a process can leave its seat"), over real processes (_session-sharing-world.ts).
 */

test("a rival seat whose processes stand in its tree, and none of whose placement strays, leaves both sessions bindable", async () => {
  expect(await bindableBeside("rival only")).toEqual({ canBindChosen: true, canBindOther: true });
});

test("a process carrying the rival's placement outside its tree shares the session it holds, and only that one", async () => {
  expect(await bindableBeside("stray")).toEqual({ canBindChosen: false, canBindOther: true });
});

test("a stray of the rival whose descriptors cannot be read leaves no session provably the seat's alone", async () => {
  expect(await bindableBeside("unreadable stray")).toEqual({ canBindChosen: false, canBindOther: false });
});

test("a stray of the rival that ends while its descriptors are read holds nothing, so both sessions are bindable", async () => {
  expect(await bindableBeside("ending stray")).toEqual({ canBindChosen: true, canBindOther: true });
});

test("a process in no seat's tree whose environment is hidden is no seat's, as it is to a seat's stop", async () => {
  expect(await bindableBeside("hidden outsider")).toEqual({ canBindChosen: true, canBindOther: true });
});
