import { describe, expect, test } from "bun:test";
import { freeNameOf, programNameOf, seatNameFor, seatPrefixOf } from "./seat-name.policy.ts";

const SEATD = "git@github.com:torad-labs/seatd.git";
const SEATD_DEV = { kind: "repository", folder: "/w/seatd", origin: SEATD, checkout: "dev" } as const;
/** The most bytes a new seat's name may take (19-contracts.md section 5). */
const NAME_LIMIT = 64;
/** A name at the limit with a count of 2 keeps this much of itself: the count takes `-2`. */
const COUNTED_KEEPS = 62;

describe("a seat is named project-worktree-session", () => {
  test("cleaning and adding the project prefix is idempotent only at a whole-name boundary", () => {
    const input = { place: SEATD_DEV, cwd: "/w/seatd" };
    const name = seatNameFor({ ...input, session: "Fix the Codex composer!" });
    expect(name).toBe("seatd-dev-fix-the-codex-composer");
    expect(seatNameFor({ ...input, session: name })).toBe(name);
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: "seatd-dev-claude-2" })).toBe(
      "seatd-dev-claude-2",
    );
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: "seatd-devtools" })).toBe(
      "seatd-dev-seatd-devtools",
    );
  });
});

describe("the project and worktree parts", () => {
  test("a linked worktree's branch names it by its last part, and a program by its file name", () => {
    const place = {
      kind: "repository",
      folder: "/w/repo",
      origin: "https://github.com/example/web-app",
      checkout: "campaign/ask-cards",
    } as const;
    expect(
      seatNameFor({ place, cwd: "/w/repo-campaign-ask-cards", session: programNameOf("/usr/bin/bash") }),
    ).toBe("web-app-ask-cards-bash");
  });

  test("without a remote the repository folder names the project, suppressing a duplicate branch", () => {
    const place = { kind: "repository", folder: "/w/Docs Dev", origin: undefined, checkout: "main" } as const;
    expect(seatNameFor({ place, cwd: "/w/Docs Dev", session: "codex" })).toBe("docs-dev-main-codex");
    const matching = { ...place, folder: "/w/splice", checkout: "splice" };
    expect(seatNameFor({ place: matching, cwd: "/w/splice", session: "claude" })).toBe("splice-claude");
  });

  test("a detached head's commit is a code, so the name leaves the worktree out", () => {
    const place = { kind: "repository", folder: "/w/seatd", origin: SEATD, checkout: "4fdc80c" } as const;
    expect(seatNameFor({ place, cwd: "/w/seatd", session: "bun" })).toBe("seatd-bun");
    expect(seatPrefixOf({ place, cwd: "/w/seatd" })).toBe("seatd");
  });

  test("outside a repository the folder names the project", () => {
    expect(seatNameFor({ place: { kind: "outside" }, cwd: "/home/m/notes/", session: "vim" })).toBe(
      "notes-vim",
    );
    expect(seatNameFor({ place: { kind: "unknown" }, cwd: "/", session: "top" })).toBe("top");
  });
});

describe("what a name holds at its edges", () => {
  test("a name never runs past the 64 bytes a seat's name may take, nor ends in a dash it was cut at", () => {
    const name = seatNameFor({
      place: SEATD_DEV,
      cwd: "/w/seatd",
      session: "review the whole inkling optimization campaign before it lands on main tonight",
    });
    expect(name.length).toBeLessThanOrEqual(NAME_LIMIT);
    expect(name.startsWith("seatd-dev-review-the-whole-inkling")).toBe(true);
    expect(name.endsWith("-")).toBe(false);
    // A single session part is capped before the whole name. Put a separator exactly at byte 64.
    const prefix = "seatd-dev-";
    const head = prefix + "a".repeat(NAME_LIMIT - prefix.length - 1);
    const clipped = seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: `${head}-suffix` });
    expect(clipped).toBe(head);
  });

  test("a session name with nothing a name can hold leaves the project and worktree", () => {
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: "!!!" })).toBe("seatd-dev");
    expect(seatNameFor({ place: { kind: "unknown" }, cwd: "/", session: "" })).toBe("seat");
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
