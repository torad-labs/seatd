import { expect, test } from "bun:test";
import { guardFrame } from "./frame-guard.ts";

/** The original protocol 1 set: accidental removals must still fail even when newer verbs are registered. */
const EVERY_VERB: readonly string[] = [
  "spawn",
  "write",
  "submit",
  "readScreen",
  "resize",
  "signal",
  "kill",
  "attach",
  "subscribe",
  "list",
  "alive",
  "quiesce",
  "whoami",
  "attach_token_mint",
  "declare",
  "undeclare",
  "start",
  "stop",
  "resume",
  "restart",
  "recover",
  "sendMessage",
  "deliveryStatus",
  "status",
  "identify",
];

test("adding an extension preserves the legacy verb set without admitting retired or unregistered verbs", () => {
  const names = new Set([...EVERY_VERB, "note"]);
  const registered = (verb: string): boolean => names.has(verb);
  const removed = [
    "hello",
    "detach",
    "spawn2",
    "reward_write",
    "closeclaimwindow",
    "",
    "snapshot",
    "restore",
    "reward-write",
    "claim",
    "closeClaimWindow",
    "audit",
  ];
  for (const verb of [...EVERY_VERB, ...removed]) {
    const ordinary = guardFrame({ verb });
    expect(guardFrame({ verb }, registered), verb).toEqual(ordinary);
    let expected: unknown = { ok: false, error: "unknownVerb" };
    if (EVERY_VERB.includes(verb)) {
      expected = { ok: true, value: { verb } };
    }
    expect<unknown>(ordinary, verb).toEqual(expected);
  }
  expect(guardFrame({ verb: "note" })).toEqual({ ok: false, error: "unknownVerb" });
  const args = { text: "hi" };
  for (const verb of ["note", "write"]) {
    expect(guardFrame({ verb, args }, registered)).toEqual({ ok: true, value: { verb, args } });
    expect(guardFrame({ verb, args: [] }, registered)).toEqual({ ok: false, error: "argsNotAnObject" });
  }
});
