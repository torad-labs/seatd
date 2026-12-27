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

test("profile overrides merge into shipped agent checks and keep the other fields and bounds", () => {
  const initial = readAgentChecks({ builtIn, profiles: undefined });
  expect(initial.problems).toEqual([]);
  const shipped = readCheck(initial.checks.antigravity);
  expect(shipped.agent).toBe("agy");
  expect(shipped.isOnInstall).toBe(false);
  expect(shipped.isOnAgentChange).toBe(false);
  expect(shipped.launch[0]).toBe("--agy");
  const { checks, problems } = readAgentChecks({
    builtIn,
    profiles: overriding({ onAgentChange: true, bounds: { givenMs: 1500 } }),
  });

  expect(problems).toEqual([]);
  expect(readCheck(checks.antigravity).isOnAgentChange).toBe(true);
  expect(readCheck(checks.antigravity).isOnInstall).toBe(false);
  expect(readCheck(checks.antigravity).bounds).toEqual({
    turnEndMs: 10_000,
    givenMs: 1500,
    readMs: 30_000,
    afterStepMs: 30_000,
    readAfterUpdateMs: 5000,
    echoMs: 2000,
    answerMs: 3000,
    broughtUpMs: 120_000,
    stoppedMs: 10_000,
  });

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
  const layered = readAgentChecks({ builtIn, profiles });
  expect(layered.problems).toEqual([]);
  expect(readCheck(layered.checks.antigravity).bounds).toEqual({
    ...readCheck(checks.antigravity).bounds,
    readMs: 9000,
  });
});

test("a null check disables the harness", () => {
  const { checks, problems } = readAgentChecks({ builtIn, profiles: overriding(null) });

  expect(problems).toEqual([]);
  expect(checks.antigravity).toBeUndefined();
});

test("malformed fields exclude the whole check and identify the invalid profile field", () => {
  for (const [patch, problem] of [
    [{ bounds: { givenMs: "5s" } }, "bounds.givenMs must be a whole number of milliseconds, 0 or more"],
    [
      { transcript: "~/agent/transcript.jsonl" },
      "transcript must hold {session}, the agent's conversation id",
    ],
  ] as const) {
    const { checks, problems } = readAgentChecks({ builtIn, profiles: overriding(patch) });
    expect(checks.antigravity, problem).toBeUndefined();
    expect(problems, problem).toEqual([`pipeHarnessMap.harnesses.antigravity.check.${problem}`]);
  }

  // Nor does a check run that does not say which records are the agent's own steps.
  const { step: _step, ...unnamed } = builtIn.antigravity;
  const without = readAgentChecks({ builtIn: { antigravity: unnamed }, profiles: undefined });
  expect(without.checks.antigravity).toBeUndefined();
  expect(without.problems).toEqual(["pipeHarnessMap.harnesses.antigravity.check.step must be an object"]);
});

test("a custom harness can supply a complete check but cannot invent a delete command", () => {
  // A harness with no built-in delete command may give only [].
  const whole = { ...builtIn.antigravity, agent: "other-agent", forget: [] };
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { other: { check: whole } } } }];

  const { checks, problems } = readAgentChecks({ builtIn, profiles });

  expect(problems).toEqual([]);
  expect(readCheck(checks.other).agent).toBe("other-agent");
  expect(readCheck(checks.other).harness).toBe("other");
  expect(forgetProblemsOf(["conversations", "clean", "{session}"], "other")).toEqual([
    "pipeHarnessMap.harnesses.other.check.forget must be [] for a harness with no built-in delete command",
  ]);
  expect(forgetProblemsOf([], "other")).toEqual([]);
});

/** The problems an override of the delete command gives, for `harness`. */
function forgetProblemsOf(forget: readonly string[], harness = "antigravity"): readonly string[] {
  const check = { ...builtIn.antigravity, forget };
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { [harness]: { check } } } }];
  return readAgentChecks({ builtIn, profiles }).problems;
}

const AT = "pipeHarnessMap.harnesses.antigravity.check.forget";
const COUNT_PROBLEM = `${AT} must have the built-in delete command's 4 arguments (conversations clean --yes {session}), renamed at most, so nothing can be added; or give []`;

test("a delete override may only rename words or opt out; a change to scope excludes the entire check", () => {
  for (const [forget, expected] of [
    [[], []],
    [["conversation", "delete", "--yes", "{session}"], []],
    [["conversations", "clean", "--yes", "--older-than", "1s", "{session}"], [COUNT_PROBLEM]],
    [["conversations", "clean", "--yes", "{session}", "another-id"], [COUNT_PROBLEM]],
    [
      ["conversations", "clean", "--all", "{session}"],
      [`${AT}[2] is --all where the built-in delete command has --yes; only its words may be renamed`],
    ],
    [
      ["conversations", "clean", "now", "{session}"],
      [`${AT}[2] is now where the built-in delete command has --yes; only its words may be renamed`],
    ],
    [
      ["conversations", "clean", "{session}", "--yes"],
      [
        `${AT}[2] is {session} where the built-in delete command has --yes; only its words may be renamed`,
        `${AT}[3] is --yes where the built-in delete command has {session}; only its words may be renamed`,
      ],
    ],
    [
      ["--yes", "clean", "conversations", "{session}"],
      [
        `${AT}[0] is --yes where the built-in delete command has the word conversations; a word may only be renamed`,
        `${AT}[2] is conversations where the built-in delete command has --yes; only its words may be renamed`,
      ],
    ],
  ] as const) {
    const label = JSON.stringify(forget);
    const { checks, problems } = readAgentChecks({ builtIn, profiles: overriding({ forget }) });
    expect(problems, label).toEqual([...expected]);
    let accepted: AgentCheck | undefined;
    if (expected.length === 0) {
      accepted = expect.objectContaining({ forget: [...forget] });
    }
    expect(checks.antigravity, label).toEqual(accepted);
  }
});
