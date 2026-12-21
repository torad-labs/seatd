import { expect, test } from "bun:test";
import { CLI_VERSION } from "./cli-version.ts";
import { aliasesOf, canonicalNameOf } from "./command-alias.policy.ts";
import { COMMAND_SPECS, isCommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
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
  return value.filter(isRecord);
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

test("every command in COMMAND_SPECS has one generated entry, then each family has one", () => {
  const entries = recordsOf(helpIndexJson().commands);
  const names = Object.keys(COMMAND_SPECS).filter(isCommandName);
  expect(entries.map((entry) => entry.internalName)).toEqual([...names, ...FAMILIES]);
});

test("every command's entry is fully described", () => {
  const entries = recordsOf(helpIndexJson().commands);
  const names = Object.keys(COMMAND_SPECS).filter(isCommandName);

  for (const command of names) {
    const entry = entries.find((candidate) => candidate.internalName === command);
    if (entry === undefined) {
      throw new Error(`no help entry for ${command}`);
    }
    const spec = COMMAND_SPECS[command];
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

    const examples = recordsOf(entry.examples);
    expect(examples.length).toBe(EXAMPLES_PER_COMMAND);
    expect(examples.every((example) => Array.isArray(example.argv) && typeof example.text === "string")).toBe(
      true,
    );
  }
});

test("stdout kinds: subscribe streams, the terminals draw, the rest answer one JSON value", () => {
  expect(helpCommandJson("subscribe").stdout).toBe("ndjson");
  expect(helpCommandJson("attach").stdout).toBe("tty");
  expect(helpCommandJson("top").stdout).toBe("tty");
  expect(helpCommandJson("list").stdout).toBe("json");
});

test("one command's entry stands alone, the same object the index holds", () => {
  const alone = helpCommandJson("sendMessage");
  expect(alone.name).toBe("send-message");
  expect(alone.aliases).toEqual(["sendMessage"]);
  expect(alone.internalName).toBe("sendMessage");
  const inIndex = recordsOf(helpIndexJson().commands).find((entry) => entry.internalName === "sendMessage");
  expect(inIndex).toEqual(alone);
});

test("each family's entry lists every action its page lists, by name, synopsis and summary", () => {
  for (const family of FAMILIES) {
    const entry = helpFamilyJson(family);
    const { usage, actions } = helpFamilyOf(family);
    expect(entry).toMatchObject({ name: family, aliases: [], group: expect.any(String), synopsis: usage[0] });
    expect(entry.group).not.toBe("");
    expect(typeof entry.summary).toBe("string");
    expect(recordsOf(entry.actions)).toEqual(
      actions.map(([synopsis, summary]) => ({ name: synopsis.split(" ")[0], synopsis, summary })),
    );
    expect(recordsOf(entry.examples).length).toBe(EXAMPLES_PER_COMMAND);
    const inIndex = recordsOf(helpIndexJson().commands).find((candidate) => candidate.name === family);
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
