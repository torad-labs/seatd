import { expect, test } from "bun:test";
import { cliCommand } from "./_remote-ssh-fixture.ts";
import { programArguments } from "./program-arguments.policy.ts";

const executable = `${import.meta.dir}/seatd-entry.ts`;

// A program parses trailing options; a command keeps them as data and rejects the program-only root.
function run(args: readonly string[]): { code: number; error: string } {
  const child = Bun.spawnSync([...cliCommand("seatd", ["run", ...args, "--unknown"])], { env: {} });
  return { code: child.exitCode, error: child.stderr.toString().trim() };
}

const programError = { code: 1, error: "unrecognized workflow option" };

test("an explicit program beats executable lookup before or after run options", () => {
  const options = ["--objective", "launch.json", "--id=demo", "--json"];
  const expected = ["run", ...options, "entry.ts"];
  expect(programArguments(["run", "--program", ...options, "entry.ts"], () => true)).toEqual(expected);
  expect(programArguments(["run", ...options, "--program", "entry.ts"], () => true)).toEqual(expected);
  expect(run(["--program", ...options, executable])).toEqual(programError);
  expect(run([...options, "--program", executable])).toEqual(programError);
});

test("only an executable document becomes a command and its arguments stay literal", () => {
  const words = ["run", "entry.ts", "--program", "--id", "data"];
  expect(programArguments(words, () => true)).toEqual(["run", "--", ...words.slice(1)]);
  expect(programArguments(words, () => false)).toEqual(words);
  const root = ["--program-root", "."];
  expect(run([...root, executable, "--program", "--id", "data"])).toEqual({
    code: 1,
    error: "Use run [--id ID] -- COMMAND [ARG ...]",
  });
  expect(run([...root, `${import.meta.dir}/program-arguments.policy.ts`])).toEqual(programError);
});
