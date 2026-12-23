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

describe("the detach chord as reported by the terminal", () => {
  test("key protocol, lock modifiers and intervening releases do not change the chord", () => {
    const prefixes = [KITTY_CTRL_A, OTHER_KEYS_CTRL_A, "\u001b[97;69u", "\u001b[97;133u"];
    const releases = ["\u001b[97;5:3u", "\u001b[57442;1:3u"];
    for (const prefix of prefixes) {
      const one = { forwarded: prefix, shouldDetach: false };
      expect(typed(prefix), prefix).toEqual(one);
      expect(typed(prefix, prefix), prefix).toEqual(one);
      const paste = "\u001b[200~d\u001b[201~";
      expect(typed(prefix, paste), prefix).toEqual({ forwarded: prefix + paste, shouldDetach: false });
      for (const key of ["d", KITTY_D]) {
        const chord = prefix + key;
        const expected = { forwarded: "", shouldDetach: true };
        expect(typed(chord), chord).toEqual(expected);
        expect(typed(prefix, ...releases, key), chord).toEqual(expected);
      }
      expect(typed(prefix, ...releases, "x"), prefix).toEqual({
        forwarded: `${prefix}${releases.join("")}x`,
        shouldDetach: false,
      });
    }
  });

  test("a prefix chosen by the environment is read in its reported form", () => {
    expect(detachChordName(resolveDetachPrefix())).toBe("Ctrl-A d");
    expect(detachChordName(resolveDetachPrefix("C-b"))).toBe("Ctrl-B d");
    expect(detachChordName(resolveDetachPrefix("^Q"))).toBe("Ctrl-Q d");
    const gate = new DetachGate(resolveDetachPrefix("C-b"));
    expect(gate.accept("\u001b[98;5u").forwarded).toBe("");
    expect(gate.accept("d").shouldDetach).toBe(true);
  });
});

describe("keys the gate passes on", () => {
  test("only a complete prefix in one read can capture d; other reports and a lone Escape pass immediately", () => {
    const gate = new DetachGate(resolveDetachPrefix());
    const otherKeys = "\u001b[97;6ud\u001b[97;5:3ud";
    expect(gate.accept(otherKeys)).toMatchObject({ forwarded: otherKeys, shouldDetach: false });
    expect(gate.accept("\u001b[97")).toMatchObject({ forwarded: "\u001b[97", shouldDetach: false });
    expect(gate.accept(";5u").forwarded).toBe(";5u");
    expect(gate.accept("d")).toMatchObject({ forwarded: "d", shouldDetach: false });
    expect(gate.accept("\u001b").forwarded).toBe("\u001b");
    expect(gate.hasPendingPrefix).toBe(false);
  });
});
