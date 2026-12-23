import { expect, test } from "bun:test";
import { parseInboxCommand } from "../inbox/inbox-command.policy.ts";
import { parseWorkspaceCommand } from "../workspace/workspace-command.policy.ts";
import { parse } from "./_command-line-fixtures.ts";
import { CLI_VERSION } from "./cli-version.ts";
import { aliasesOf, canonicalNameOf } from "./command-alias.policy.ts";
import { COMMAND_SPECS, isCommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { helpFamilyOf } from "./help-family.policy.ts";
import { helpCommandJson, helpFamilyJson, helpIndexJson } from "./help-json.policy.ts";

/*
 * `seatd help --json` is the printed help as data: generated from the same specs and usage words,
 * so a script reads what the parser accepts and the pages say.
 */

/** The examples every entry carries: common, modifier, and scripted. */
const EXAMPLES_PER_COMMAND = 3;
/** The command families the index lists after the commands. */
const FAMILIES = ["workspace", "inbox", "workflow"] as const;

const ABSOLUTE_PATH = /^\//u;
/** A flag spelled as one argv word: `--` and lower-case words joined by dashes. */
const ONE_FLAG_WORD = /^--[a-z][a-z-]*$/u;

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordsOf(value: unknown): readonly JsonRecord[] {
  if (!Array.isArray(value)) {
    throw new Error("expected an array in the help index");
  }
  if (!value.every(isRecord)) {
    throw new Error("non-object in the help index");
  }
  return value;
}

function isDescribed(rows: readonly JsonRecord[]): boolean {
  return rows.every((row) => typeof row.description === "string" && row.description.length > 0);
}

test("the index carries the schema version, the CLI version, globals, exit codes and binaries", () => {
  const index = helpIndexJson();
  expect(index.schemaVersion).toBe(1);
  expect(index.cliVersion).toBe(CLI_VERSION);

  const globals = recordsOf(index.globals);
  expect(globals.find((flag) => flag.name === "--json")?.value).toBe(false);
  expect(globals.find((flag) => flag.name === "--root")?.value).toBe(true);
  expect(globals.some((flag) => flag.name === "--no-color")).toBe(true);
  expect(globals.find((flag) => flag.name === "--help")?.aliases).toEqual(["-h"]);
  for (const flag of globals) {
    // Each name is one argv word a script can pass as it is: no comma, no space, no placeholder.
    expect(String(flag.name)).toMatch(ONE_FLAG_WORD);
    expect(Array.isArray(flag.aliases)).toBe(true);
  }

  const exitCodes = recordsOf(index.exitCodes);
  expect(exitCodes.map((entry) => entry.code)).toEqual(expect.arrayContaining(Object.values(EXIT_CODE)));
  expect(exitCodes.every((entry) => typeof entry.meaning === "string" && entry.meaning.length > 0)).toBe(
    true,
  );

  const binaries = recordsOf(index.binaries);
  expect(binaries.map((binary) => binary.name)).toEqual([
    "seat",
    "seatd-attach",
    "seatd-send",
    "seatd-pipe",
    "seatd-workflows",
    "seatd-daemon",
    "seatd-holder",
  ]);
  expect(binaries.every((binary) => typeof binary.role === "string" && binary.role.length > 0)).toBe(true);
});

function hasLaunchFolder(line: ReturnType<typeof parse>): boolean {
  if (line.kind === "run" && (line.command.name === "start" || line.command.name === "declare")) {
    const { provider, workDir } = line.command.request;
    return provider === undefined || (workDir !== undefined && ABSOLUTE_PATH.test(workDir));
  }
  return true;
}

test("the index describes every command in order with runnable examples and absolute launch folders", () => {
  const entries = recordsOf(helpIndexJson().commands);
  const names = Object.keys(COMMAND_SPECS).filter(isCommandName);
  expect(entries.map((entry) => entry.internalName)).toEqual([...names, ...FAMILIES]);
  const streams: Readonly<Record<string, string>> = { subscribe: "ndjson", attach: "tty", top: "tty" };
  for (const command of names) {
    const entry = entries.find((candidate) => candidate.internalName === command);
    if (entry === undefined) {
      throw new Error(`no help entry for ${command}`);
    }
    const spec = COMMAND_SPECS[command];
    expect(entry).toEqual(helpCommandJson(command));
    expect(entry.stdout, command).toBe(streams[command] ?? "json");
    expect(entry.name).toBe(canonicalNameOf(command));
    expect(entry.aliases).toEqual([...aliasesOf(command)]);
    expect(typeof entry.group).toBe("string");
    expect(entry.group).not.toBe("");
    expect(typeof entry.summary).toBe("string");

    const flags = recordsOf(entry.flags);
    expect(flags.length).toBe(spec.valueFlags.length + spec.switchFlags.length);
    expect(isDescribed(flags)).toBe(true);
    expect(flags.every((flag) => typeof flag.value === "boolean")).toBe(true);

    const operands = recordsOf(entry.operands);
    expect(operands.length).toBeGreaterThanOrEqual(spec.operands.length);
    expect(isDescribed(operands)).toBe(true);

    const examples = examplesOf(command);
    expect(entry.examples, command).toEqual(examples);
    expect(examples, command).toHaveLength(EXAMPLES_PER_COMMAND);
    for (const example of examples) {
      expect(Array.isArray(example.argv), command).toBe(true);
      const line = parse(...example.argv);
      expect(typeof example.text, command).toBe("string");
      expect(line, example.text).toMatchObject({ kind: "run", command: { name: command } });
      expect(hasLaunchFolder(line), example.text).toBe(true);
    }
  }
});

test("each family lists its page actions and the example argv selects the advertised action", () => {
  const entries = recordsOf(helpIndexJson().commands);
  for (const family of FAMILIES) {
    const entry = helpFamilyJson(family);
    const { usage, actions } = helpFamilyOf(family);
    expect(entry).toMatchObject({ name: family, aliases: [], group: expect.any(String), synopsis: usage[0] });
    expect(entry.group).not.toBe("");
    expect(typeof entry.summary).toBe("string");
    expect(recordsOf(entry.actions)).toEqual(
      actions.map(([synopsis, summary]) => ({ name: synopsis.split(" ")[0], synopsis, summary })),
    );
    const examples = examplesOf(family);
    expect<unknown>(entry.examples, family).toEqual(examples);
    expect(examples, family).toHaveLength(EXAMPLES_PER_COMMAND);
    for (const { argv, text } of examples) {
      expect(argv[0], text).toBe(family);
      expect(
        actions.map(([synopsis]) => synopsis.split(" ")[0]),
        text,
      ).toContain(argv[1]);
    }
    const inIndex = entries.find((candidate) => candidate.name === family);
    expect(inIndex).toEqual(entry);
  }
  expect(recordsOf(helpFamilyJson("workflow").actions).map((action) => action.name)).toEqual([
    "build",
    "check",
    "test",
    "replay",
    "run",
    "show",
    "list",
    "resolve",
    "cancel",
    "migrate",
  ]);
  expect(recordsOf(helpFamilyJson("workspace").actions).map((action) => action.name)).toContain("pane-split");
  expect(recordsOf(helpFamilyJson("inbox").actions).map((action) => action.name)).toEqual([
    "send",
    "pending",
    "cancel",
    "now",
    "stop",
  ]);
});

test("workspace and inbox examples select the advertised action", () => {
  for (const { argv, text } of examplesOf("workspace")) {
    expect(parseWorkspaceCommand(argv), text).toMatchObject({ ok: true, value: { action: argv[1] } });
  }
  for (const { argv, text } of examplesOf("inbox")) {
    expect(parseInboxCommand(argv), text).toMatchObject({
      ok: true,
      value: { action: argv[1], seat: "agent" },
    });
  }
});
