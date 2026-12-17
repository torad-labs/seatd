import { expect, test } from "bun:test";
import { readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtIn from "./check-defaults.json" with { type: "json" };

/*
 * An agent check is data: the built-in check for a harness, laid under the overrides a seatd root's
 * `harness-profiles.json` gives for it. This protects that the shipped check reads whole, that an override changes
 * only what it names, that `null` removes a check, and that a check with a value it cannot run on is refused with
 * the path to the bad value rather than run with a guess.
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
  const whole = { ...builtIn.antigravity, agent: "other-agent" };
  const profiles = [{ provider: "claude", pipeHarnessMap: { harnesses: { other: { check: whole } } } }];

  const { checks, problems } = readAgentChecks({ builtIn, profiles });

  expect(problems).toEqual([]);
  expect(readCheck(checks.other).agent).toBe("other-agent");
  expect(readCheck(checks.other).harness).toBe("other");
});
