import { describe, expect, test } from "bun:test";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { runSeatd } from "./seatd-run.service.ts";

/*
 * Help as the process boundary meets it: a bare `seatd` is the summary, help under either spelling
 * is the same canonical page, and `--json` answers with the help envelope, never prose.
 */

/** The fewest commands the index can hold while covering the spec table. */
const FEWEST_COMMANDS = 40;
/** The command families help lists beside the commands. */
const FAMILIES: readonly string[] = ["workspace", "inbox", "workflow"];

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonRecordOf(line: string | undefined): JsonRecord {
  const parsed: unknown = JSON.parse(line ?? "");
  if (!isRecord(parsed)) {
    throw new Error("the line was not a JSON object");
  }
  return parsed;
}

function resultOf(envelope: JsonRecord): JsonRecord {
  if (!isRecord(envelope.result)) {
    throw new Error("the envelope carries no result object");
  }
  return envelope.result;
}

async function run(
  ...argv: string[]
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: {},
    cwd: "/work/here",
    isStdinTty: true,
    output: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
    },
    readStdin: async () => "",
  };
  const code = await runSeatd({ argv, environment });
  return { code, out, err };
}

describe("a bare seatd and the summary spellings", () => {
  test("seatd, seatd --help, seatd -h and seatd help print the summary on stdout and exit 0", async () => {
    for (const argv of [[], ["--help"], ["-h"], ["help"]]) {
      const result = await run(...argv);
      expect(result.code).toBe(0);
      expect(result.err).toEqual([]);
      expect(result.out.join("\n")).toContain("First seat");
      expect(result.out.join("\n")).toContain("Run 'seatd help <command>' for flags and examples.");
    }
  });
});

describe("one command's page", () => {
  test("both spellings of the topic print the same canonical page", async () => {
    const kebab = await run("help", "send-message");
    const legacy = await run("help", "sendMessage");
    const flagged = await run("send-message", "--help");
    for (const result of [kebab, legacy, flagged]) {
      expect(result.code).toBe(0);
    }
    expect(legacy.out).toEqual(kebab.out);
    expect(flagged.out).toEqual(kebab.out);
    expect(kebab.out[0]).toStartWith("usage: seatd send-message");
    expect(kebab.out.join("\n")).toContain("Aliases: sendMessage");
  });

  test("the command families print their pages, with actions and examples", async () => {
    for (const family of FAMILIES) {
      const result = await run("help", family);
      expect(result.code).toBe(0);
      expect(result.out[0]).toBe(`usage: seatd ${family} <action> [arguments]`);
      expect(result.out.join("\n")).toContain("\nActions\n");
      expect(result.out.join("\n")).toContain("\nExamples\n");
    }
  });

  test("a bare workflow and both help flags describe the client without starting a coordinator", async () => {
    const page = await run("help", "workflow");
    const text = page.out.join("\n");
    expect(text).toContain("ID CASE ANSWER_JSON");
    expect(text).toContain("exit 1");
    expect(text).not.toContain("unknown seat or message");
    for (const argv of [["workflow"], ["workflow", "-h"], ["--help", "workflow"]]) {
      expect(await run(...argv)).toEqual(page);
    }
  });

  test("seatd help options prints the global options", async () => {
    const result = await run("help", "options");
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain("Options for every command");
    expect(result.out.join("\n")).toContain("--no-color");
  });
});

describe("help --json", () => {
  test("answers with the help envelope and the generated index", async () => {
    const result = await run("help", "--json");
    expect(result.code).toBe(0);
    expect(result.out.length).toBe(1);
    const envelope = jsonRecordOf(result.out[0]);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("help");
    const body = resultOf(envelope);
    expect(body.schemaVersion).toBe(1);
    const commands: unknown = body.commands;
    if (!Array.isArray(commands)) {
      throw new Error("the index carries no commands array");
    }
    expect(commands.length).toBeGreaterThan(FEWEST_COMMANDS);
  });

  test("a bare seatd under --json answers with the index too", async () => {
    const result = await run("--json");
    expect(result.code).toBe(0);
    expect(jsonRecordOf(result.out[0]).command).toBe("help");
  });

  test("help <command> --json answers with just that command's entry", async () => {
    const result = await run("help", "sendMessage", "--json");
    expect(result.code).toBe(0);
    const entry = resultOf(jsonRecordOf(result.out[0]));
    expect(entry.name).toBe("send-message");
    expect(entry.internalName).toBe("sendMessage");
  });
});

describe("help --json for the command families", () => {
  test("the index lists the command families with their actions", async () => {
    const commands: unknown = resultOf(jsonRecordOf((await run("help", "--json")).out[0])).commands;
    if (!Array.isArray(commands)) {
      throw new Error("the index carries no commands array");
    }
    const families = commands.filter(isRecord).filter((entry) => FAMILIES.includes(String(entry.name)));
    expect(families.map((entry) => entry.name)).toEqual([...FAMILIES]);
    for (const family of families) {
      expect(Array.isArray(family.actions) && family.actions.length > 0).toBe(true);
    }
  });

  test("family help answers with the family's entry, however the line is spelled", async () => {
    for (const family of FAMILIES) {
      for (const argv of [
        ["help", family, "--json"],
        ["--json", "help", family],
        [family, "--help", "--json"],
      ]) {
        const result = await run(...argv);
        expect({ argv, code: result.code, lines: result.out.length }).toEqual({ argv, code: 0, lines: 1 });
        const envelope = jsonRecordOf(result.out[0]);
        expect(envelope).toMatchObject({ ok: true, command: "help", result: { name: family, aliases: [] } });
        const actions: unknown = resultOf(envelope).actions;
        expect(Array.isArray(actions) && actions.every(isRecord) && actions.length > 0).toBe(true);
      }
    }
  });
});

describe("help --json refusals", () => {
  test("an unknown topic under --json exits 2 with a JSON refusal", async () => {
    const result = await run("help", "nope", "--json");
    expect(result.code).toBe(2);
    const refusal = jsonRecordOf(result.out[0]);
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toBe("USAGE");
  });

  test("an option or word help does not take is refused, exit 2, with a suggestion where one is near", async () => {
    for (const argv of [
      ["help", "read-screen", "--unrecognized", "--json"],
      ["help", "options", "extraneous", "--json"],
      ["help", "workspace", "junk", "--json"],
      ["help", "workflow", "junk", "--json"],
      ["read-screen", "--unrecognized", "--help", "--json"],
    ]) {
      const result = await run(...argv);
      expect({ argv, code: result.code, lines: result.out.length }).toEqual({ argv, code: 2, lines: 1 });
      expect(jsonRecordOf(result.out[0])).toMatchObject({ ok: false, error: "USAGE" });
    }
    const typo = jsonRecordOf((await run("help", "status", "--jsn", "--json")).out[0]);
    expect(typo).toMatchObject({ ok: false, error: "USAGE", suggestion: "--json" });
  });
});
