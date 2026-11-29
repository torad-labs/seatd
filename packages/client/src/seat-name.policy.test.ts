import { describe, expect, test } from "bun:test";
import { freeNameOf, programNameOf, seatNameFor, seatPrefixOf } from "./seat-name.policy.ts";

const SEATD = "git@github.com:torad-labs/seatd.git";
const SEATD_DEV = { kind: "repository", folder: "/w/seatd", origin: SEATD, checkout: "dev" } as const;
/** The most bytes a new seat's name may take (19-contracts.md section 5). */
const NAME_LIMIT = 64;
/** A name at the limit with a count of 2 keeps this much of itself: the count takes `-2`. */
const COUNTED_KEEPS = 62;

describe("a seat is named project-worktree-session", () => {
  test("the repository's remote name, the branch, and the program's name until a person names the session", () => {
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd/apps", session: programNameOf("claude") })).toBe(
      "seatd-dev-claude",
    );
  });

  test("a person's session name takes the program's place, cleaned to letters, digits, _ and .", () => {
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: "Fix the Codex composer!" })).toBe(
      "seatd-dev-fix-the-codex-composer",
    );
  });

  test("a session name that already starts with the seat's project and worktree is not given them twice", () => {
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

  test("without a remote the repository's folder names the project", () => {
    const place = { kind: "repository", folder: "/w/Docs Dev", origin: undefined, checkout: "main" } as const;
    expect(seatNameFor({ place, cwd: "/w/Docs Dev", session: "codex" })).toBe("docs-dev-main-codex");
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

  test("a part the project already says is not said twice", () => {
    const place = { kind: "repository", folder: "/w/splice", origin: undefined, checkout: "splice" } as const;
    expect(seatNameFor({ place, cwd: "/w/splice", session: "claude" })).toBe("splice-claude");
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
  });

  test("a session name with nothing a name can hold leaves the project and worktree", () => {
    expect(seatNameFor({ place: SEATD_DEV, cwd: "/w/seatd", session: "!!!" })).toBe("seatd-dev");
    expect(seatNameFor({ place: { kind: "unknown" }, cwd: "/", session: "" })).toBe("seat");
  });
});

describe("a name another seat holds gets the next count", () => {
  test("the name itself while it is free", () => {
    expect(freeNameOf("seatd-dev-claude", new Set(["seatd-dev-bash"]))).toBe("seatd-dev-claude");
  });

  test("-2, then -3, past every count already held", () => {
    expect(freeNameOf("seatd-dev-claude", new Set(["seatd-dev-claude"]))).toBe("seatd-dev-claude-2");
    expect(freeNameOf("seatd-dev-claude", new Set(["seatd-dev-claude", "seatd-dev-claude-2"]))).toBe(
      "seatd-dev-claude-3",
    );
  });

  test("a count on a name at the length limit cuts the name to make room for it", () => {
    const long = "a".repeat(NAME_LIMIT);
    expect(freeNameOf(long, new Set([long]))).toBe(`${"a".repeat(COUNTED_KEEPS)}-2`);
  });
});
