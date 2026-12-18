import { describe, expect, test } from "bun:test";
import { DetachGate, detachChordName, resolveDetachPrefix } from "./detach-gate.policy.ts";

/** Ctrl-A as kitty reports it once a program in the seat asks for its keyboard protocol, as Claude Code does. */
const KITTY_CTRL_A = "\u001b[97;5u";
/** Ctrl-A as xterm's modifyOtherKeys reports it. */
const OTHER_KEYS_CTRL_A = "\u001b[27;5;97~";
const KITTY_D = "\u001b[100u";

/** Feeds each read to a gate on the default prefix, and says what reached the seat and whether it detached. */
function typed(...reads: string[]): { readonly forwarded: string; readonly shouldDetach: boolean } {
  const gate = new DetachGate(resolveDetachPrefix());
  let forwarded = "";
  for (const read of reads) {
    const result = gate.accept(read);
    forwarded += result.forwarded;
    if (result.shouldDetach) {
      return { forwarded, shouldDetach: true };
    }
  }
  return { forwarded: forwarded + gate.flushPending(), shouldDetach: false };
}

describe("the detach chord as the operator is told it", () => {
  test("names the default prefix by its letter", () => {
    expect(detachChordName(resolveDetachPrefix())).toBe("Ctrl-A d");
  });

  test("names a prefix the environment chose by the letter it was given", () => {
    expect(detachChordName(resolveDetachPrefix("C-b"))).toBe("Ctrl-B d");
    expect(detachChordName(resolveDetachPrefix("^Q"))).toBe("Ctrl-Q d");
  });
});

describe("the prefix the environment names", () => {
  test("a single control character is the prefix as it is typed", () => {
    expect(resolveDetachPrefix("\u0002")).toBe("\u0002");
    expect(resolveDetachPrefix("\u001d")).toBe("\u001d");
    expect(resolveDetachPrefix("\u001f")).toBe("\u001f");
  });

  test("a single character that is not a control character is no prefix: Ctrl-A stays, so a plain key never detaches", () => {
    for (const spec of ["x", "~", "\u0000", "\u007f"]) {
      expect(resolveDetachPrefix(spec)).toBe("\u0001");
    }
  });
});

describe("the detach chord typed while a program in the seat has the terminal report keys", () => {
  test("Ctrl-A as kitty reports it, then d in a later read, detaches with nothing sent", () => {
    expect(typed(KITTY_CTRL_A, "d")).toEqual({ forwarded: "", shouldDetach: true });
  });

  test("Ctrl-A as modifyOtherKeys reports it, then d, detaches", () => {
    expect(typed(OTHER_KEYS_CTRL_A, "d")).toEqual({ forwarded: "", shouldDetach: true });
  });

  test("a d that kitty reports as a key detaches too, in the same read as the prefix", () => {
    expect(typed(`${KITTY_CTRL_A}${KITTY_D}`)).toEqual({ forwarded: "", shouldDetach: true });
  });

  test("the releases and modifier keys reported between the two keys leave the chord whole", () => {
    expect(typed(KITTY_CTRL_A, "\u001b[97;5:3u", "\u001b[57442;1:3u", `${KITTY_D}`)).toEqual({
      forwarded: "",
      shouldDetach: true,
    });
  });

  test("Caps Lock or Num Lock on changes nothing", () => {
    expect(typed("\u001b[97;69u", "d")).toEqual({ forwarded: "", shouldDetach: true });
    expect(typed("\u001b[97;133u", "d")).toEqual({ forwarded: "", shouldDetach: true });
  });

  test("a prefix chosen by the environment is read in its reported form", () => {
    const gate = new DetachGate(resolveDetachPrefix("C-b"));
    expect(gate.accept("\u001b[98;5u").forwarded).toBe("");
    expect(gate.accept("d").shouldDetach).toBe(true);
  });
});

describe("keys the gate passes on", () => {
  test("a held prefix no detach key follows reaches the seat as the report it came as", () => {
    expect(typed(KITTY_CTRL_A)).toEqual({ forwarded: KITTY_CTRL_A, shouldDetach: false });
  });

  test("a held prefix goes on with the key after it, the releases between them in their order", () => {
    expect(typed(KITTY_CTRL_A, "\u001b[97;5:3u", "x")).toEqual({
      forwarded: `${KITTY_CTRL_A}\u001b[97;5:3ux`,
      shouldDetach: false,
    });
  });

  test("the prefix reported twice sends one", () => {
    expect(typed(KITTY_CTRL_A, KITTY_CTRL_A)).toEqual({ forwarded: KITTY_CTRL_A, shouldDetach: false });
  });

  test("Ctrl-Shift-A and a release of Ctrl-A alone are keys for the seat, never the prefix", () => {
    expect(typed("\u001b[97;6ud")).toEqual({ forwarded: "\u001b[97;6ud", shouldDetach: false });
    expect(typed("\u001b[97;5:3ud")).toEqual({ forwarded: "\u001b[97;5:3ud", shouldDetach: false });
  });

  test("a paste that starts while the prefix is held goes after it, and its d is pasted text", () => {
    const paste = "\u001b[200~d\u001b[201~";
    expect(typed(KITTY_CTRL_A, paste)).toEqual({ forwarded: `${KITTY_CTRL_A}${paste}`, shouldDetach: false });
  });

  test("a report a read ends inside goes to the seat as typed, and a lone Escape is never held", () => {
    expect(typed("\u001b[97", ";5u", "d")).toEqual({ forwarded: "\u001b[97;5ud", shouldDetach: false });
    const gate = new DetachGate(resolveDetachPrefix());
    expect(gate.accept("\u001b").forwarded).toBe("\u001b");
    expect(gate.hasPendingPrefix).toBe(false);
  });
});
