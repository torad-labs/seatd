import { expect, test } from "bun:test";
import { usageLineOf } from "./usage.policy.ts";

/*
 * `seatd help` tells the operator what a command does as it is now: doctor's line names its profiles check, and
 * bypassOnFirstLaunch's says the words come from the profile.
 */

test("doctor's help names the harness profiles among its checks", () => {
  const [, summary] = usageLineOf("doctor");

  expect(summary).toContain("the capabilities and the harness profiles");
});

test("bypassOnFirstLaunch's help says the words appended are the profile's bypassArgs", () => {
  const [, summary] = usageLineOf("bypassOnFirstLaunch");

  expect(summary).toContain("its profile's bypassArgs");
  expect(summary).toContain("--permission-mode bypassPermissions when the profile names none");
});
