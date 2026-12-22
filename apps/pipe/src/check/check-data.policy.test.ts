import { expect, test } from "bun:test";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };

/*
 * An agent check is data: the built-in check for a harness, laid under the overrides a seatd root's
 * `harness-profiles.json` gives for it. This protects that the shipped check reads whole, that an override changes
 * only what it names, that `null` removes a check, and that a check with a value it cannot run on is refused with
 * the path to the bad value rather than run with a guess. And that an override of the agent's delete command may
 * rename its words or ask nothing, but never add an argument or a flag that could delete more than the run's own
 * conversation.
 */

function readCheck(check: AgentCheck | undefined): AgentCheck {
  if (check === undefined) {
    throw new Error("the check did not read");
  }
  return check;
}

function overriding(check: unknown): unknown {
  return [{ provider: "claude", pipeHarnessMap: { harnesses: { antigravity: { check } } } }];
}

test("the shipped Antigravity check reads whole, on by default at install and at an agent change", () => {
  const { checks, problems } = readAgentChecks({ builtIn, profiles: undefined });

  expect(problems).toEqual([]);
  expect(readCheck(checks.antigravity).agent).toBe("agy");
  expect(readCheck(checks.antigravity).isOnInstall).toBe(true);
  expect(readCheck(checks.antigravity).isOnAgentChange).toBe(true);
  expect(readCheck(checks.antigravity).launch[0]).toBe("--acp");
});

test("an override changes only the fields it names", () => {
  const { checks, problems } = readAgentChecks({
    builtIn,
    profiles: overriding({ onAgentChange: false, bounds: { givenMs: 1500 } }),
  });

  expect(problems).toEqual([]);
  expect(readCheck(checks.antigravity).isOnAgentChange).toBe(false);
  expect(readCheck(checks.antigravity).isOnInstall).toBe(true);
  expect(readCheck(checks.antigravity).bounds).toEqual({
    turnEndMs: 10_000,
    givenMs: 1500,
    readMs: 30_000,
    afterStepMs: 30_000,
    readAfterUpdateMs: 5000,
    echoMs: 2000,
    answerMs: 3000,
  });
});

test("later profiles are laid over earlier ones", () => {
  const profiles = [
    {
      provider: "claude",
      pipeHarnessMap: { harnesses: { antigravity: { check: { bounds: { givenMs: 1500 } } } } },
    },
    {
      provider: "claude",
      pipeHarnessMap: { harnesses: { antigravity: { check: { bounds: { readMs: 9000 } } } } },
    },
  ];

  const { checks } = readAgentChecks({ builtIn, profiles });

  expect(readCheck(checks.antigravity).bounds).toMatchObject({ givenMs: 1500, readMs: 9000 });
});

test("a null check removes the harness's check", () => {
  const { checks, problems } = readAgentChecks({ builtIn, profiles: overriding(null) });

  expect(problems).toEqual([]);
  expect(checks.antigravity).toBeUndefined();
});

test("a bound that is not a whole number of milliseconds is refused, naming where it is", () => {
  const { checks, problems } = readAgentChecks({
    builtIn,
    profiles: overriding({ bounds: { givenMs: "5s" } }),
  });

  expect(checks.antigravity).toBeUndefined();
  expect(problems).toEqual([
    "pipeHarnessMap.harnesses.antigravity.check.bounds.givenMs must be a whole number of milliseconds, 0 or more",
  ]);
});

test("what the agent is only told may be left out, and is refused when it names no record", () => {
  const { notice: _notice, ...unnamed } = builtIn.antigravity;
  const without = readAgentChecks({ builtIn: { antigravity: unnamed }, profiles: undefined });
  const wrong = readAgentChecks({ builtIn, profiles: overriding({ notice: "SYSTEM_MESSAGE" }) });

  expect(without.problems).toEqual([]);
  expect(readCheck(without.checks.antigravity).notice).toBeUndefined();
  expect(wrong.checks.antigravity).toBeUndefined();
  expect(wrong.problems).toEqual(["pipeHarnessMap.harnesses.antigravity.check.notice must be an object"]);
});

test("a transcript path that cannot name the conversation is refused", () => {
  const { checks, problems } = readAgentChecks({
    builtIn,
    profiles: overriding({ transcript: "~/agent/transcript.jsonl" }),
  });

  expect(checks.antigravity).toBeUndefined();
  expect(problems).toEqual([
    "pipeHarnessMap.harnesses.antigravity.check.transcript must hold {session}, the agent's conversation id",
  ]);
});

test("a profile can add a check for a harness the built-in data has none for, given whole", () => {
  // A harness with no built-in delete command may give only [].
  const whole = { ...builtIn.antigravity, agent: "other-agent", forget: [] };
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { other: { check: whole } } } }];

  const { checks, problems } = readAgentChecks({ builtIn, profiles });

  expect(problems).toEqual([]);
  expect(readCheck(checks.other).agent).toBe("other-agent");
  expect(readCheck(checks.other).harness).toBe("other");
});

/** The problems an override of the delete command gives, for `harness`. */
function forgetProblemsOf(forget: readonly string[], harness = "antigravity"): readonly string[] {
  const check = { ...builtIn.antigravity, forget };
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { [harness]: { check } } } }];
  return readAgentChecks({ builtIn, profiles }).problems;
}

const AT = "pipeHarnessMap.harnesses.antigravity.check.forget";
const COUNT_PROBLEM = `${AT} must have the built-in delete command's 4 arguments (conversations clean --yes {session}), renamed at most, so nothing can be added; or give []`;

test("an override that adds to the delete command is refused, and its check is not run", () => {
  const { checks } = readAgentChecks({
    builtIn,
    profiles: overriding({ forget: ["conversations", "clean", "--yes", "--older-than", "1s", "{session}"] }),
  });

  expect(checks.antigravity).toBeUndefined();
  expect(forgetProblemsOf(["conversations", "clean", "--yes", "--older-than", "1s", "{session}"])).toEqual([
    COUNT_PROBLEM,
  ]);
  expect(forgetProblemsOf(["conversations", "clean", "--yes", "{session}", "another-id"])).toEqual([
    COUNT_PROBLEM,
  ]);
});

test("an override that swaps in a flag the built-in command lacks is refused, naming the flag", () => {
  expect(forgetProblemsOf(["conversations", "clean", "--all", "{session}"])).toEqual([
    `${AT}[2] is --all where the built-in delete command has --yes; only its words may be renamed`,
  ]);
});

test("an override that drops --yes, or moves {session}, is refused: only the built-in command's words are renamed", () => {
  expect(forgetProblemsOf(["conversations", "clean", "now", "{session}"])).toEqual([
    `${AT}[2] is now where the built-in delete command has --yes; only its words may be renamed`,
  ]);
  expect(forgetProblemsOf(["conversations", "clean", "{session}", "--yes"])).toEqual([
    `${AT}[2] is {session} where the built-in delete command has --yes; only its words may be renamed`,
    `${AT}[3] is --yes where the built-in delete command has {session}; only its words may be renamed`,
  ]);
  expect(forgetProblemsOf(["--yes", "clean", "conversations", "{session}"])).toEqual([
    `${AT}[0] is --yes where the built-in delete command has the word conversations; a word may only be renamed`,
    `${AT}[2] is conversations where the built-in delete command has --yes; only its words may be renamed`,
  ]);
});

test("a harness with no built-in check may give only [] as its delete command", () => {
  expect(forgetProblemsOf(["conversations", "clean", "{session}"], "other")).toEqual([
    "pipeHarnessMap.harnesses.other.check.forget must be [] for a harness with no built-in delete command",
  ]);
  expect(forgetProblemsOf([], "other")).toEqual([]);
});

test("an override may ask no delete, or rename the delete command's words", () => {
  const never = readAgentChecks({ builtIn, profiles: overriding({ forget: [] }) });
  const renamed = readAgentChecks({
    builtIn,
    profiles: overriding({ forget: ["conversation", "delete", "--yes", "{session}"] }),
  });

  expect({ never: never.problems, renamed: renamed.problems }).toEqual({ never: [], renamed: [] });
  expect(readCheck(never.checks.antigravity).forget).toEqual([]);
  expect(readCheck(renamed.checks.antigravity).forget).toEqual([
    "conversation",
    "delete",
    "--yes",
    "{session}",
  ]);
});
