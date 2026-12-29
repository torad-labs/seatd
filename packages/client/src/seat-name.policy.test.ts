import { describe, expect, test } from "bun:test";
import { freeNameOf, programNameOf, seatNameFor, seatPrefixOf } from "./seat-name.policy.ts";

const SEATD = "git@github.com:torad-labs/seatd.git";
const SEATD_DEV = { kind: "repository", folder: "/w/seatd", origin: SEATD, checkout: "dev" } as const;
/** The most bytes a new seat's name may take (19-contracts.md section 5). */
const NAME_LIMIT = 64;
/** A name at the limit with a count of 2 keeps this much of itself: the count takes `-2`. */
const COUNTED_KEEPS = 62;

describe("the project and worktree parts", () => {
  test("project, checkout and session use the most specific available name without repeating a branch", () => {
    const local = { kind: "repository", origin: undefined, folder: "/w/Docs Dev", checkout: "main" } as const;
    const detached = { ...SEATD_DEV, checkout: "4fdc80c" };
    const unknown = { kind: "unknown" } as const;
    for (const [place, cwd, session, expected] of [
      [
        {
          kind: "repository",
          folder: "/w/repo",
          origin: "https://github.com/example/web-app",
          checkout: "campaign/ask-cards",
        },
        "/w/repo-campaign-ask-cards",
        programNameOf("/usr/bin/bash"),
        "web-app-ask-cards-bash",
      ],
      [local, local.folder, "codex", "docs-dev-main-codex"],
      [{ ...local, folder: "/w/splice", checkout: "splice" }, "/w/splice", "claude", "splice-claude"],
      [detached, detached.folder, "bun", "seatd-bun"],
      [{ kind: "outside" }, "/home/m/notes/", "vim", "notes-vim"],
      [unknown, "/", "top", "top"],
      [SEATD_DEV, SEATD_DEV.folder, "!!!", "seatd-dev"],
      [unknown, "/", "", "seat"],
      [SEATD_DEV, SEATD_DEV.folder, "Fix the Codex composer!", "seatd-dev-fix-the-codex-composer"],
      // A session that already carries the prefix keeps its name; one that only starts like it does not.
      [SEATD_DEV, SEATD_DEV.folder, "seatd-dev-claude-2", "seatd-dev-claude-2"],
      [SEATD_DEV, SEATD_DEV.folder, "seatd-devtools", "seatd-dev-seatd-devtools"],
    ] as const) {
      expect(seatNameFor({ place, cwd, session }), expected).toBe(expected);
      // A seat's own name, given back as its session, is not prefixed twice.
      expect(seatNameFor({ place, cwd, session: expected }), expected).toBe(expected);
    }
    expect(seatPrefixOf({ place: detached, cwd: detached.folder })).toBe("seatd");
  });
});

describe("what a name holds at its edges", () => {
  test("a name never runs past the 64 bytes a seat's name may take, nor ends in a dash it was cut at", () => {
    const name = seatNameFor({
      place: SEATD_DEV,
      cwd: "/w/seatd",
      session: "review the whole catalog optimization campaign before it lands on main tonight",
    });
    expect(name.length).toBeLessThanOrEqual(NAME_LIMIT);
    expect(name.startsWith("seatd-dev-review-the-whole-catalog")).toBe(true);
    expect(name.endsWith("-")).toBe(false);
    // A single session part is capped before the whole name. Put a separator exactly at byte 64.
    const prefix = "seatd-dev-";
    const head = prefix + "a".repeat(NAME_LIMIT - prefix.length - 1);
    const clipped = seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: `${head}-suffix` });
    expect(clipped).toBe(head);
    // A single part cut at a word break leaves no dash either, at the name's end or inside it.
    const session = "Fix the composer redraw when the window is resized";
    const cut = "fix-the-composer-redraw-when-the-window";
    const place = { ...SEATD_DEV, checkout: undefined };
    expect(seatNameFor({ place, cwd: "/w/seatd", session })).toBe(`seatd-${cut}`);
    const branch = { ...SEATD_DEV, checkout: session.replaceAll(" ", "-") };
    expect(seatNameFor({ place: branch, cwd: "/w/seatd", session: "claude" })).toBe(`seatd-${cut}-claude`);
  });
});

describe("a name another seat holds gets the next count", () => {
  test("a free name fills the first gap and reserves space for the count at the length limit", () => {
    const base = "seatd-dev-claude";
    const long = "a".repeat(NAME_LIMIT);
    const stem = long.slice(0, COUNTED_KEEPS);
    const held = new Set([`${base}-3`, `${stem}-3`]);
    expect(freeNameOf(base, held)).toBe(base);
    expect(freeNameOf(long, held)).toBe(long);
    held.add(base);
    held.add(long);
    expect(freeNameOf(base, held)).toBe(`${base}-2`);
    expect(freeNameOf(long, held)).toBe(`${stem}-2`);
    held.add(`${base}-2`);
    held.add(`${stem}-2`);
    expect(freeNameOf(base, held)).toBe(`${base}-4`);
    expect(freeNameOf(long, held)).toBe(`${stem}-4`);
  });
});
