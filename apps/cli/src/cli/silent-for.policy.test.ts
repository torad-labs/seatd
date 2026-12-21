import { expect, test } from "bun:test";
import { parseCommandLine } from "./command-line.policy.ts";

/*
 * `--silent-for` (#344) on the command line: `subscribe` takes it for one seat, `wait` takes it with `silent` among
 * its states, each of `silent` and `--silent-for` needs the other, and a threshold under a second is refused.
 */

const CWD = "/work/project";
const TEN_MINUTES_MS = 600_000;
const ONE_SECOND_MS = 1000;

test("subscribe SEAT --silent-for carries the threshold in milliseconds", () => {
  expect(parseCommandLine({ argv: ["subscribe", "w", "--silent-for", "10m"], cwd: CWD })).toMatchObject({
    kind: "run",
    command: { name: "subscribe", target: { kind: "seat", seat: "w" }, silentForMs: TEN_MINUTES_MS },
  });
});

test("subscribe without --silent-for asks for no silence", () => {
  const parsed = parseCommandLine({ argv: ["subscribe", "w"], cwd: CWD });
  expect(parsed).toMatchObject({ kind: "run", command: { name: "subscribe" } });
  expect(parsed.kind === "run" && "silentForMs" in parsed.command).toBe(false);
});

test("wait --until dead,silent --silent-for carries both", () => {
  expect(
    parseCommandLine({ argv: ["wait", "w", "--until", "dead,silent", "--silent-for", "1s"], cwd: CWD }),
  ).toMatchObject({
    kind: "run",
    command: { name: "wait", seat: "w", until: ["dead", "silent"], silentForMs: ONE_SECOND_MS },
  });
});

test("the refused spellings of --silent-for each say why", () => {
  for (const [argv, reason] of [
    [["subscribe", "--group", "g", "--silent-for", "1m"], "subscribe --silent-for watches one seat"],
    [["subscribe", "--all", "--silent-for", "1m"], "subscribe --silent-for watches one seat"],
    [["subscribe", "w", "--silent-for", "500ms"], "--silent-for must be at least 1s"],
    [["wait", "w", "--until", "silent"], "--until silent needs --silent-for <duration>"],
    [["wait", "w", "--silent-for", "1m"], "--silent-for needs silent among the --until states"],
    [["wait", "--capacity", "--silent-for", "1m"], "--until and --silent-for wait on a seat"],
  ] as const) {
    const parsed = parseCommandLine({ argv: [...argv], cwd: CWD });
    expect(parsed.kind).toBe("usage");
    expect(parsed.kind === "usage" && parsed.reason.startsWith(reason)).toBe(true);
  }
});
