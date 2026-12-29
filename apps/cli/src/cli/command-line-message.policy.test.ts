import { describe, expect, test } from "bun:test";
import { commandOf, parse, reasonOf, reasonText } from "./_command-line-fixtures.ts";

describe("sendMessage text and its options", () => {
  test("only no words or a lone dash select stdin; words imply neither a wait nor a delivery choice", () => {
    expect(commandOf("sendMessage", "b")).toMatchObject({ text: { kind: "stdin", isExplicit: false } });
    expect(commandOf("sendMessage", "b", "-")).toMatchObject({ text: { kind: "stdin", isExplicit: true } });
    const legacy = parse("sendMessage", "b", "hi", "-h");
    expect(parse("send-message", "b", "hi", "-h")).toEqual(legacy);
    expect(parse("send", "b", "hi", "-h")).toEqual(legacy);
    expect(legacy).toMatchObject({
      kind: "run",
      command: { name: "sendMessage", text: { kind: "words", text: "hi -h" } },
    });
    expect(commandOf("sendMessage", "b", "hello", "there")).toStrictEqual({
      name: "sendMessage",
      seat: "b",
      text: { kind: "words", text: "hello there" },
      isWait: false,
      idempotencyKey: undefined,
    });
  });
});

describe("global options around sendMessage text", () => {
  test("an option before the seat or between the seat and the text is still an option", () => {
    expect(parse("sendMessage", "-h")).toMatchObject({ kind: "help", command: "sendMessage" });
    expect(commandOf("send-message", "b", "-h")).toMatchObject({
      name: "sendMessage",
      text: { kind: "words", text: "-h" },
    });
    expect(parse("sendMessage", "b", "--help")).toMatchObject({ kind: "help", command: "sendMessage" });
    for (const argv of [
      ["--json", "--root", "/r", "sendMessage", "b", "hi"],
      ["sendMessage", "--json", "--root=/r", "b", "hi"],
      ["sendMessage", "b", "--json", "--root", "/r", "hi"],
      ["sendMessage", "--idempotency-key", "k1", "b", "--json", "--root", "/r", "hi"],
    ]) {
      expect(parse(...argv), argv.join(" ")).toMatchObject({
        kind: "run",
        options: { isJson: true, root: "/r" },
        command: { name: "sendMessage", seat: "b", text: { kind: "words", text: "hi" } },
      });
    }
  });
});

describe("sendMessage text that looks like an option", () => {
  test("--json, --root and --help inside the text neither switch on JSON, take a folder nor ask for help", () => {
    for (const argv of [
      ["sendMessage", "builder-a", "print", "it", "as", "--json", "please"],
      ["sendMessage", "builder-a", "use", "--root", "dir"],
      ["sendMessage", "builder-a", "use", "--root=dir"],
      ["sendMessage", "builder-a", "run", "it", "with", "--help", "please"],
    ]) {
      const line = parse(...argv);
      expect(line, argv.join(" ")).toMatchObject({
        kind: "usage",
        command: "sendMessage",
        options: { isJson: false, root: undefined, color: "auto" },
      });
      expect(reasonText(line)).toContain("goes after --");
    }
  });

  test("after -- both global and command options are literal, just like quoted text", () => {
    for (const command of ["send-message", "sendMessage", "type"]) {
      expect(parse(command, "b", "hi", "--json"), command).toMatchObject({
        kind: "run",
        options: { isJson: true },
        command: { text: { kind: "words", text: "hi" } },
      });
      const literal = parse(command, "b", "hi", "--", "--json");
      expect(literal, command).toEqual(parse(command, "b", "hi --json"));
      expect(literal, command).toMatchObject({
        kind: "run",
        options: { isJson: false },
        command: { text: { kind: "words", text: "hi --json" } },
      });
    }
    const text = "please rerun with --wait";
    const quoted = commandOf("sendMessage", "b", text);
    expect(quoted).toMatchObject({ text: { kind: "words", text }, isWait: false, idempotencyKey: undefined });
    expect(commandOf("sendMessage", "b", "--", ...text.split(" "))).toEqual(quoted);
    expect(commandOf("sendMessage", "b", "hello", "--", "--wait", "--idempotency-key", "k1")).toMatchObject({
      text: { kind: "words", text: "hello --wait --idempotency-key k1" },
      isWait: false,
      idempotencyKey: undefined,
    });
  });
});

describe("sendMessage's own options", () => {
  test("the command's own options go before the text", () => {
    expect(reasonOf("sendMessage", "b", "--delivery", "peer", "hello")).toBe("--delivery must be terminal");
    expect(commandOf("sendMessage", "b", "--delivery", "terminal", "hello")).toMatchObject({
      delivery: "terminal",
      isWait: false,
      text: { kind: "words", text: "hello" },
    });
    const options = ["--delivery", "terminal", "--wait", "--idempotency-key", "k1"];
    expect(commandOf("sendMessage", "b", ...options, "hi", "there")).toMatchObject({
      delivery: "terminal",
      text: { kind: "words", text: "hi there" },
      isWait: true,
      idempotencyKey: "k1",
    });
    const text = ["--force", "-h", "--json", "--root", "dir"];
    expect(
      parse("--json", "sendMessage", "--wait", "--idempotency-key=k2", "b", "--verbatim", "--", ...text),
    ).toMatchObject({
      kind: "run",
      options: { isJson: true, root: undefined, color: "auto" },
      command: {
        isWait: true,
        idempotencyKey: "k2",
        verbatim: true,
        text: { kind: "words", text: "--force -h --json --root dir" },
      },
    });
  });
});

describe("done's result text", () => {
  test("only a lone - reads standard input, so a bare done never waits on an open pipe", () => {
    expect(commandOf("done", "-")).toMatchObject({ text: { kind: "stdin" } });
    expect(commandOf("done", "all", "green")).toMatchObject({ text: { kind: "words", text: "all green" } });
    expect(reasonOf("done")).toBe("no result text: give the words, - for standard input, or --result-file");
    expect(reasonOf("done", "--work-id", "task-1")).toStartWith("no result text:");
  });

  test("a -h before any word of the result asks for help; after one, or after --, it is part of the result", () => {
    expect(parse("done", "-h")).toMatchObject({ kind: "help", command: "done" });
    expect(parse("done", "--work-id", "task-1", "-h")).toMatchObject({ kind: "help", command: "done" });
    expect(commandOf("done", "fixed", "-h")).toMatchObject({ text: { kind: "words", text: "fixed -h" } });
    expect(commandOf("done", "--", "-h")).toMatchObject({ text: { kind: "words", text: "-h" } });
  });
});
