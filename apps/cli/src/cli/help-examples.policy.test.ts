import { expect, test } from "bun:test";
import { parseInboxCommand } from "../inbox/inbox-command.policy.ts";
import { parseWorkspaceCommand } from "../workspace/workspace-command.policy.ts";
import { type CommandLine, parseCommandLine } from "./command-line.policy.ts";
import { COMMAND_SPECS, isCommandName } from "./command-spec.policy.ts";
import { examplesOf, type HelpExample, quickStartExamples } from "./help-examples.policy.ts";

/*
 * Every example on every help page is copy-pasteable in the strict sense: its argv goes through
 * the real parser and comes out a run of that command, and what it asks the daemon for is what the
 * daemon takes. An example that no longer parses, or would be refused, fails here first.
 */

/** The examples every topic's page carries: common, modifier, and scripted. */
const EXAMPLES_PER_TOPIC = 3;
const CWD = "/work/here";
/** A folder the daemon takes: an absolute path. */
const ABSOLUTE_PATH = /^\//u;

function lineOf(example: HelpExample): CommandLine {
  return parseCommandLine({ argv: example.argv, cwd: CWD });
}

/** The fields of a start or declare request that decide whether the daemon can make a seat from it. */
interface LaunchFields {
  readonly text: string;
  readonly provider: string | undefined;
  readonly workDir: string | undefined;
}

/** What each start and declare the help shows, the quick start's included, sends the daemon. */
function launchFieldsOfExamples(): readonly LaunchFields[] {
  const examples = [...examplesOf("start"), ...examplesOf("declare"), ...quickStartExamples()];
  return examples.flatMap((example): LaunchFields[] => {
    const line = lineOf(example);
    if (line.kind !== "run" || (line.command.name !== "start" && line.command.name !== "declare")) {
      return [];
    }
    const { provider, workDir } = line.command.request;
    return [{ text: example.text, provider, workDir }];
  });
}

test("each command has exactly three examples, and every one parses as a run of it", () => {
  for (const command of Object.keys(COMMAND_SPECS).filter(isCommandName)) {
    const examples = examplesOf(command);
    expect(examples.length).toBe(EXAMPLES_PER_TOPIC);
    for (const example of examples) {
      expect({ example: example.text, parsed: lineOf(example) }).toMatchObject({
        parsed: { kind: "run", command: { name: command } },
      });
    }
  }
});

test("the workspace and inbox families each have three examples their own parsers accept", () => {
  const workspace = examplesOf("workspace");
  const inbox = examplesOf("inbox");
  expect(workspace.length).toBe(EXAMPLES_PER_TOPIC);
  expect(inbox.length).toBe(EXAMPLES_PER_TOPIC);
  for (const example of workspace) {
    expect({ example: example.text, parsed: parseWorkspaceCommand(example.argv) }).toMatchObject({
      parsed: { ok: true, value: { action: example.argv[1] } },
    });
  }
  for (const example of inbox) {
    expect({ example: example.text, parsed: parseInboxCommand(example.argv) }).toMatchObject({
      parsed: { ok: true, value: { action: example.argv[1], seat: "agent" } },
    });
  }
});

test("every start that names a program also names a folder, as a seat with no declaration needs", () => {
  const launches = launchFieldsOfExamples();
  expect(launches.some((launch) => launch.text.startsWith("seatd start "))).toBe(true);
  for (const launch of launches.filter((candidate) => candidate.provider !== undefined)) {
    expect({ example: launch.text, workDir: launch.workDir }).toEqual({
      example: launch.text,
      workDir: expect.stringMatching(ABSOLUTE_PATH),
    });
  }
});

test("the quick start makes a shell seat, types a line into it with Enter, reads it, and stops it", () => {
  const lines = quickStartExamples().map(lineOf);
  expect(lines).toMatchObject([
    {
      kind: "run",
      command: { name: "start", request: { seat: "demo", provider: "bash", workDir: CWD } },
    },
    {
      kind: "run",
      command: { name: "type", seat: "demo", isEnter: true, text: { kind: "words", text: "echo hello" } },
    },
    { kind: "run", command: { name: "readScreen", seat: "demo" } },
    { kind: "run", command: { name: "stop", seat: "demo" } },
  ]);
});

test("the shown line is the argv, quoted where a shell needs it", () => {
  const [first] = examplesOf("type");
  expect(first?.text).toBe("seatd type demo 'echo hello'");
  const [common] = examplesOf("spawn");
  expect(common?.text).toBe("seatd spawn < request.json");
  expect(common?.argv).toEqual(["spawn"]);
  expect(quickStartExamples().map((example) => example.text)).toEqual([
    "seatd start demo --provider bash --work-dir .",
    "seatd type demo --enter 'echo hello'",
    "seatd read-screen demo",
    "seatd stop demo",
  ]);
});
