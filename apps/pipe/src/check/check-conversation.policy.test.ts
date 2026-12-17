import { expect, test } from "bun:test";
import { forgetArgsOf, isForgetCommand } from "./check-conversation.policy.ts";

/*
 * How a run asks the agent to delete the conversation it created. This protects that the id is one whole argument
 * of the agent's own delete command, given once, and that a command that could carry it any other way, or an id
 * that is not a plain one, asks nothing.
 */

const ID = "19ee3648-a616-418d-b498-e5c1ff6a3248";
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
