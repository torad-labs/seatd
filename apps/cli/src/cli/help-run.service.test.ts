import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { run } from "./_run-seatd.ts";

/** The command families help lists beside the commands. */
const FAMILIES: readonly string[] = ["workspace", "inbox", "workflow"];

function jsonObjectOf(line: string | undefined): JsonObject {
  const parsed: JsonValue = JSON.parse(line ?? "");
  if (!isJsonObjectValue(parsed)) {
    throw new Error("the line was not a JSON object");
  }
  return parsed;
}

function resultOf(envelope: JsonObject): JsonObject {
  if (!isJsonObjectValue(envelope.result)) {
    throw new Error("the envelope carries no result object");
  }
  return envelope.result;
}

test("all top-level help spellings print the same summary on stdout and exit 0", async () => {
  const summary = await run();
  expect(summary.code).toBe(0);
  expect(summary.err).toEqual([]);
  expect(summary.out).toContain("First seat");
  expect(summary.out.join("\n")).toContain("Run 'seatd help <command>' for flags and examples.");
  expect(await run("--help")).toEqual(summary);
  expect(await run("-h")).toEqual(summary);
  expect(await run("help")).toEqual(summary);
  const options = await run("help", "options");
  expect(options.code).toBe(0);
  expect(options.out.join("\n")).toContain("Options for every command");
  expect(options.out.join("\n")).toContain("--no-color");
  expect(options.out.join("\n")).toContain("Exit codes");
});

describe("family pages", () => {
  test("a bare workflow and both help flags describe the client without starting a coordinator", async () => {
    const page = await run("help", "workflow");
    const text = page.out.join("\n");
    expect(text).toContain("ID RECEIPT");
    expect(text).toContain("exit 1");
    expect(text).not.toContain("unknown seat or message");
    for (const argv of [["workflow"], ["workflow", "-h"], ["--help", "workflow"]]) {
      expect(await run(...argv)).toEqual(page);
    }
  });

  test("each family page and its JSON agree on the actions and synopsis for every spelling", async () => {
    for (const family of FAMILIES) {
      const result = await run("help", family);
      expect(result.code).toBe(0);
      expect(await run(family)).toEqual(result);
      expect(result.out[0]).toBe(`usage: seatd ${family} <action> [arguments]`);
      expect(result.out.join("\n")).toContain("\nActions\n");
      expect(result.out.join("\n")).toContain("\nExamples\n");
      const structured = await run("help", family, "--json");
      expect(structured.code).toBe(result.code);
      expect(structured.out).toHaveLength(1);
      const envelope = jsonObjectOf(structured.out[0]);
      expect(envelope).toMatchObject({
        ok: true,
        command: "help",
        result: { name: family, aliases: [], synopsis: `${family} <action> [arguments]` },
      });
      const { actions } = resultOf(envelope);
      if (!Array.isArray(actions)) {
        throw new Error(`no actions in help for ${family}`);
      }
      const entries = actions.filter(isJsonObjectValue);
      expect(entries).not.toBeEmpty();
      expect(entries).toHaveLength(actions.length);
      for (const action of entries) {
        const name = String(action.name);
        expect(
          result.out.some((line) => line.trimStart().startsWith(name)),
          name,
        ).toBe(true);
      }
      expect(await run("--json", "help", family)).toEqual(structured);
      expect(await run(family, "--help", "--json")).toEqual(structured);
    }
  });
});

describe("help --json", () => {
  test("a command's JSON help matches its entry in the index", async () => {
    const result = await run("help", "--json");
    expect(result.code).toBe(0);
    expect(result.out.length).toBe(1);
    const envelope = jsonObjectOf(result.out[0]);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("help");
    const body = resultOf(envelope);
    expect(body.schemaVersion).toBe(1);
    const { commands } = body;
    if (!Array.isArray(commands)) {
      throw new Error("the index carries no commands array");
    }
    expect(await run("--json")).toEqual(result);
    expect(await run("help", "options", "--json")).toEqual(result);

    const entries = commands.filter(isJsonObjectValue);
    const single = await run("help", "sendMessage", "--json");
    expect(single.code).toBe(0);
    expect(single.out).toHaveLength(1);
    const message = entries.find((entry) => entry.name === "send-message");
    expect(message).toMatchObject({ internalName: "sendMessage", aliases: ["sendMessage"] });
    expect<unknown>(jsonObjectOf(single.out[0])).toEqual({ ok: true, command: "help", result: message });
    expect(await run("--json", "help", "send-message")).toEqual(single);
    expect(await run("send-message", "--help", "--json")).toEqual(single);
    const human = await run("help", "sendMessage");
    expect(human.code).toBe(0);
    expect(human.out[0]).toStartWith(`usage: seatd ${message?.name}`);
    expect(human.out).toContain("Aliases: sendMessage");
    expect(human.err).toEqual([]);
    expect(await run("send-message", "--help")).toEqual(human);
    expect(await run("help", "send-message")).toEqual(human);
  });
});

describe("help --json refusals", () => {
  test("an option or word help does not take is refused, exit 2, with a suggestion where one is near", async () => {
    for (const [argv, reason] of [
      [["help", "nope"], "unknown command nope"],
      [["help", "inbox", "--bogus"], "unknown option --bogus; help takes only a topic"],
      [["help", "read-screen", "--unrecognized"], "unknown option --unrecognized; help takes only a topic"],
      [["help", "options", "extraneous"], "unexpected argument extraneous; help takes one topic"],
      [["help", "workflow", "junk"], "unexpected argument junk; help takes one topic"],
      [["help", "workspace", "junk"], "unexpected argument junk; help takes one topic"],
      [["read-screen", "--unrecognized", "--help"], "unknown option --unrecognized"],
    ] as const) {
      const result = await run(...argv, "--json");
      expect({ argv, code: result.code, lines: result.out.length }).toEqual({ argv, code: 2, lines: 1 });
      expect(jsonObjectOf(result.out[0])).toMatchObject({ ok: false, error: "USAGE", reason });
    }
    const typo = jsonObjectOf((await run("help", "status", "--jsn", "--json")).out[0]);
    expect(typo).toMatchObject({ ok: false, error: "USAGE", suggestion: "--json" });
  });
});
