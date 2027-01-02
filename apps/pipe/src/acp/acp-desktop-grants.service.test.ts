import { expect, test } from "bun:test";
import { createDesktopGrants } from "./acp-desktop-grants.service.ts";

/*
 * A grant reaches the call it was given for or none: it is taken once, for exactly its arguments, only when no
 * other grant waits for them; a call is granted once and never after it ended; a change inside the turn
 * drops what waits and reopens no call; the turn's end forgets the calls, and drops every grant but a subagent's,
 * which waits until that subagent goes on; a call whose grant a Stop took back is told so.
 */

const AGENTS = { subagent: undefined };
const HELPER = "conversation-of-a-helper";

test("only the exact grant is consumed once, even across duplicate approvals and a later launch", () => {
  const grants = createDesktopGrants();
  const first = { callKey: "place", toolUseId: "card-1", callId: "call-1", ...AGENTS };
  grants.bank(first);
  grants.bank(first);
  expect([
    grants.take("other")?.toolUseId,
    grants.take("place")?.toolUseId,
    grants.take("place")?.toolUseId,
  ]).toEqual([undefined, "card-1", undefined]);
  grants.bank(first);
  expect(grants.take("place")?.toolUseId).toBeUndefined();
  grants.bank({ callKey: "place", toolUseId: "card-2", callId: "call-2", ...AGENTS });
  expect(grants.take("place")?.toolUseId).toBe("card-2");
});

test("only a single live approval for the same arguments identifies a launch", () => {
  for (const [ended, expected] of [
    [undefined, undefined],
    ["call-1", "card-2"],
    ["call-2", "card-1"],
  ] as const) {
    const grants = createDesktopGrants();
    grants.retireCall("early");
    grants.bank({ callKey: "place", toolUseId: "late", callId: "early", ...AGENTS });
    expect(grants.take("place")?.toolUseId).toBeUndefined();
    grants.bank({ callKey: "place", toolUseId: "card-1", callId: "call-1", ...AGENTS });
    grants.bank({ callKey: "place", toolUseId: "card-2", callId: "call-2", ...AGENTS });
    if (ended !== undefined) {
      grants.retireCall(ended);
    }
    expect([grants.take("place")?.toolUseId, grants.take("place")?.toolUseId], ended ?? "both live").toEqual([
      expected,
      undefined,
    ]);
  }
});

test("a subagent's leave waits on past the turn's end, and a Stop ends it with every other", () => {
  const grants = createDesktopGrants();
  const agents = { callKey: "agent's", toolUseId: "card-1", callId: "call-1", ...AGENTS };
  const subagents = { callKey: "subagent's", toolUseId: "card-2", callId: "call-2", subagent: HELPER };
  grants.bank(agents);
  grants.bank(subagents);
  grants.endTurn();
  expect([grants.take("agent's"), grants.take("subagent's")]).toEqual([undefined, subagents]);
  grants.bank(subagents);
  grants.clear();
  expect(grants.take("subagent's")).toBeUndefined();
});

test("a policy change drops grants but only turn end lets a closed call be granted again", () => {
  const grants = createDesktopGrants();
  grants.bank({ callKey: "place", toolUseId: "card-1", callId: "granted", ...AGENTS });
  grants.retireCall("ended");
  grants.drop();
  const dropped = grants.take("place")?.toolUseId;
  grants.bank({ callKey: "granted again", toolUseId: "card-2", callId: "granted", ...AGENTS });
  grants.bank({ callKey: "ended", toolUseId: "card-3", callId: "ended", ...AGENTS });

  expect([dropped, grants.take("granted again")?.toolUseId, grants.take("ended")?.toolUseId]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  grants.bank({ callKey: "place", toolUseId: "card-1", callId: "call-1", ...AGENTS });
  grants.clear();
  const cleared = grants.take("place")?.toolUseId;
  grants.bank({ callKey: "place", toolUseId: "card-2", callId: "call-1", ...AGENTS });

  expect([cleared, grants.take("place")?.toolUseId]).toEqual([undefined, "card-2"]);
});

test("a leave a subagent never used is gone once it goes on, and its next identical call is known alone", () => {
  const grants = createDesktopGrants();
  const unused = { callKey: "place", toolUseId: "card-1", callId: "call-1", subagent: HELPER };
  const others = { callKey: "other", toolUseId: "card-2", callId: "call-2", subagent: "another" };
  const next = { callKey: "place", toolUseId: "card-3", callId: "call-3", subagent: HELPER };
  grants.bank(unused);
  grants.bank(others);
  grants.retireSubagent(HELPER);
  grants.bank(next);
  expect([grants.take("place"), grants.take("other")]).toEqual([next, others]);
});

test("a Stop's word on a leave holds past the turn's end, for one call, until the call is given leave anew", () => {
  const grants = createDesktopGrants();
  const first = { callKey: "place", toolUseId: "card-1", callId: "call-1", ...AGENTS };
  const second = { callKey: "place", toolUseId: "card-2", callId: "call-2", ...AGENTS };
  grants.bank(first);
  expect(grants.takeStopped("place")).toBe(false);
  grants.stop();
  grants.endTurn();
  expect([grants.take("place"), grants.takeStopped("place"), grants.takeStopped("place")]).toEqual([
    undefined,
    true,
    false,
  ]);
  grants.bank(first);
  grants.stop();
  grants.bank(second);
  expect([grants.takeStopped("place"), grants.take("place")]).toEqual([false, second]);
});
