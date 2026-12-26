import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

/*
 * `seatd upgrade` from the command line: the latest release by default, or exactly one of --check, --to and
 * --rollback, since two modes together would leave one of them silently unused.
 */

test("upgrade defaults to latest, normalizes --to versions and rejects competing modes", () => {
  expect(commandOf("upgrade")).toEqual({ name: "upgrade", mode: { kind: "latest" } });
  expect(commandOf("upgrade", "--check")).toEqual({ name: "upgrade", mode: { kind: "check" } });
  expect(commandOf("upgrade", "--rollback")).toEqual({ name: "upgrade", mode: { kind: "rollback" } });
  expect(commandOf("upgrade", "--to", "v0.2.0")).toEqual({
    name: "upgrade",
    mode: { kind: "to", version: "0.2.0" },
  });
  expect(commandOf("upgrade", "--to", "0.2.0-rc.1")).toEqual({
    name: "upgrade",
    mode: { kind: "to", version: "0.2.0-rc.1" },
  });
  expect(reasonOf("upgrade", "--to", "latest")).toContain("not latest");
  expect(reasonOf("upgrade", "--check", "--rollback")).toContain("each used alone");
  expect(reasonOf("upgrade", "--to", "v0.2.0", "--check")).toContain("each used alone");
  expect(commandOf("upgrade", "--abandon-legacy-workflows")).toEqual({
    name: "upgrade",
    mode: { kind: "latest" },
    shouldAbandonLegacyWorkflows: true,
  });
  expect(commandOf("upgrade", "--to", "v0.2.0", "--abandon-legacy-workflows")).toEqual({
    name: "upgrade",
    mode: { kind: "to", version: "0.2.0" },
    shouldAbandonLegacyWorkflows: true,
  });
  expect(commandOf("upgrade", "--rollback", "--abandon-legacy-workflows")).toEqual({
    name: "upgrade",
    mode: { kind: "rollback" },
    shouldAbandonLegacyWorkflows: true,
  });
  expect(reasonOf("upgrade", "--check", "--abandon-legacy-workflows")).toContain(
    "cannot be used with --check",
  );
});
