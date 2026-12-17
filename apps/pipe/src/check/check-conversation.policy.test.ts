import { expect, test } from "bun:test";
import { forgetArgsOf, heldBackBy, isForgetCommand, wideningFlagsOf } from "./check-conversation.policy.ts";

/*
 * How a run asks the agent to delete the conversation it created. This protects that the id is one whole argument
 * of the agent's own delete command, given once, and that a command that could carry it any other way, or an id
 * that is not a plain one, asks nothing; that a flag the built-in command lacks is found, a renamed word is not; and
 * that a kept run, or one a process of which outlived it, asks no delete and says why.
 */

const ID = "0f3c9a2e-5b71-4d08-9e64-7a1c2b3d4e5f";
const CLEAN = ["conversations", "clean", "--yes", "{session}"];

test("the agent's own delete command is asked for the conversation by its id, as one argument", () => {
  expect(forgetArgsOf(CLEAN, ID)).toEqual(["conversations", "clean", "--yes", ID]);
});

test("a command that names the conversation inside another argument, twice, or not at all asks nothing", () => {
  for (const args of [
    ["conversations", "clean", "--id={session}"],
    ["conversations", "clean", "{session}", "{session}"],
    ["conversations", "clean", "--yes"],
    [],
  ]) {
    expect(isForgetCommand(args) && args.length > 0).toBe(false);
    expect(forgetArgsOf(args, ID)).toBeUndefined();
  }
});

test("an id that is not a plain one asks nothing", () => {
  for (const id of ["..", "../brain", "a/b-c-d-e-f", "*", "", "--all"]) {
    expect(forgetArgsOf(CLEAN, id)).toBeUndefined();
  }
});

test("a flag the built-in delete command lacks is found, while a renamed word is not", () => {
  expect(
    wideningFlagsOf(["conversations", "clean", "--yes", "--older-than", "1s", "{session}"], CLEAN),
  ).toEqual(["--older-than"]);
  expect(wideningFlagsOf(["conversation", "delete", "--yes", "{session}"], CLEAN)).toEqual([]);
});

test("a kept run, or one a process of which outlived it, asks no delete and says why", () => {
  expect(heldBackBy({ isKept: true, left: 0, agent: "agy" })).toBe("the run was kept");
  expect(heldBackBy({ isKept: false, left: 2, agent: "agy" })).toBe(
    "2 process(es) of the run outlived it, so agy may still be writing it; delete it with agy once they end",
  );
  expect(heldBackBy({ isKept: false, left: 0, agent: "agy" })).toBeUndefined();
});
