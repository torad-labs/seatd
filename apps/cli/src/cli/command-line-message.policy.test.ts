import { describe, expect, test } from "bun:test";
import { commandOf, parse, reasonOf, reasonText } from "./_command-line-fixtures.ts";

describe("sendMessage text and its options", () => {
  test("the words after the seat are the text, joined by single spaces", () => {
    expect(commandOf("sendMessage", "b", "hello", "there")).toMatchObject({
      text: { kind: "words", text: "hello there" },
      isWait: false,
      idempotencyKey: undefined,
    });
  });

  test("text that looks like options goes after a bare --", () => {
    expect(commandOf("sendMessage", "b", "--wait", "--", "--force", "now")).toMatchObject({
      text: { kind: "words", text: "--force now" },
      isWait: true,
    });
  });

  test("no words reads standard input, and a lone - asks for it", () => {
    expect(commandOf("sendMessage", "b")).toMatchObject({ text: { kind: "stdin", isExplicit: false } });
    expect(commandOf("sendMessage", "b", "-")).toMatchObject({ text: { kind: "stdin", isExplicit: true } });
  });

  test("--idempotency-key is carried", () => {
    expect(commandOf("sendMessage", "b", "--idempotency-key", "k1", "hi")).toMatchObject({
      idempotencyKey: "k1",
      text: { kind: "words", text: "hi" },
    });
    expect(commandOf("sendMessage", "--idempotency-key=k2", "b", "hi")).toMatchObject({
      idempotencyKey: "k2",
    });
  });

  test("terminal delivery is opt-in, and unsupported choices are refused", () => {
    expect(commandOf("sendMessage", "b", "--delivery", "terminal", "hello")).toMatchObject({
      delivery: "terminal",
      text: { kind: "words", text: "hello" },
    });
    expect(Object.hasOwn(commandOf("sendMessage", "b", "hello"), "delivery")).toBe(false);
    expect(reasonOf("sendMessage", "b", "--delivery", "peer", "hello")).toBe("--delivery must be terminal");
    expect(reasonOf("sendMessage", "b", "hello", "--delivery", "terminal")).toContain(
      "--delivery follows the message text",
    );
  });
});

describe("sendMessage and the global options", () => {
  test("--verbatim makes the text the caller's own turn, and only before the text", () => {
    expect(commandOf("sendMessage", "b", "--verbatim", "hello", "there")).toMatchObject({ verbatim: true });
    expect(Object.hasOwn(commandOf("sendMessage", "b", "hello"), "verbatim")).toBe(false);
    expect(reasonOf("sendMessage", "b", "hello", "--verbatim")).toContain("--verbatim");
  });

  test("-h inside the text is a word of it, whether the text is one word or many", () => {
    expect(parse("sendMessage", "builder-a", "rerun", "ls", "-h", "please")).toEqual({
      kind: "run",
      options: { isJson: false, root: undefined, color: "auto" },
      command: {
        name: "sendMessage",
        seat: "builder-a",
        text: { kind: "words", text: "rerun ls -h please" },
        isWait: false,
        idempotencyKey: undefined,
      },
    });
    expect(commandOf("sendMessage", "builder-a", "-h")).toMatchObject({
      text: { kind: "words", text: "-h" },
    });
  });
});

describe("the global options around sendMessage's text and on every other command", () => {
  test("an option before the seat or between the seat and the text is still an option", () => {
    expect(parse("sendMessage", "-h")).toMatchObject({ kind: "help", command: "sendMessage" });
    expect(parse("sendMessage", "b", "--help")).toMatchObject({ kind: "help", command: "sendMessage" });
    for (const argv of [
      ["--json", "--root", "/r", "sendMessage", "b", "hi"],
      ["sendMessage", "--json", "--root=/r", "b", "hi"],
      ["sendMessage", "b", "--json", "--root", "/r", "hi"],
      ["sendMessage", "--idempotency-key", "k1", "b", "--json", "--root", "/r", "hi"],
    ]) {
      expect(parse(...argv)).toMatchObject({
        kind: "run",
        options: { isJson: true, root: "/r" },
        command: { name: "sendMessage", seat: "b", text: { kind: "words", text: "hi" } },
      });
    }
  });

  test("every other command reads the global options wherever they sit", () => {
    expect(parse("list", "-h")).toMatchObject({ kind: "help", command: "list" });
    expect(parse("start", "b", "--provider", "claude", "-h")).toMatchObject({
      kind: "help",
      command: "start",
    });
    expect(parse("status", "b", "--json", "--root", "/r")).toMatchObject({
      kind: "run",
      options: { isJson: true, root: "/r" },
    });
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
      expect(line).toMatchObject({
        kind: "usage",
        command: "sendMessage",
        options: { isJson: false, root: undefined, color: "auto" },
      });
      expect(reasonText(line)).toContain("goes after --");
    }
  });

  test("a final --json selects JSON without entering message text", () => {
    for (const command of ["sendMessage", "send-message", "type"]) {
      expect(parse(command, "builder-a", "hi", "--json")).toMatchObject({
        kind: "run",
        options: { isJson: true },
        command: { text: { kind: "words", text: "hi" } },
      });
    }
  });

  test("a final --json is literal after the option terminator", () => {
    expect(parse("send-message", "builder-a", "hi", "--", "--json")).toMatchObject({
      kind: "run",
      options: { isJson: false },
      command: { text: { kind: "words", text: "hi --json" } },
    });
  });

  test("the text keeps its options-looking words whole after a bare --, beside the options before it", () => {
    expect(
      parse("--json", "sendMessage", "b", "--wait", "--", "-h", "--json", "--root", "dir"),
    ).toMatchObject({
      kind: "run",
      options: { isJson: true, root: undefined, color: "auto" },
      command: { isWait: true, text: { kind: "words", text: "-h --json --root dir" } },
    });
  });
});

describe("sendMessage's own options", () => {
  test("the command's own options go before the text", () => {
    expect(commandOf("sendMessage", "b", "--wait", "--idempotency-key", "k1", "hi", "there")).toMatchObject({
      text: { kind: "words", text: "hi there" },
      isWait: true,
      idempotencyKey: "k1",
    });
    expect(commandOf("sendMessage", "--wait", "b", "hi")).toMatchObject({
      text: { kind: "words", text: "hi" },
      isWait: true,
    });
  });

  test("an option of the command after the text is a usage failure that names it, never a silent change to what is sent", () => {
    for (const [option, argv] of [
      ["--wait", ["sendMessage", "b", "please", "rerun", "with", "--wait"]],
      ["--wait", ["sendMessage", "b", "hello", "--wait", "now"]],
      ["--idempotency-key", ["sendMessage", "b", "hi", "--idempotency-key", "k1"]],
      ["--idempotency-key", ["sendMessage", "b", "hi", "--idempotency-key=k1"]],
      ["--wait", ["sendMessage", "b", "-", "--wait"]],
      ["--wait", ["--json", "sendMessage", "b", "hello", "--wait"]],
    ] as const) {
      const line = parse(...argv);
      expect(line).toMatchObject({ kind: "usage", command: "sendMessage" });
      const reason = reasonText(line);
      expect(reason).toContain(`${option} follows the message text`);
      expect(reason).toContain("put options before the text");
      expect(reason).toContain("quote the text");
    }
  });

  test("the same word is text when the text is quoted into one argument or comes after a bare --", () => {
    expect(commandOf("sendMessage", "b", "please rerun with --wait")).toMatchObject({
      text: { kind: "words", text: "please rerun with --wait" },
      isWait: false,
    });
    expect(commandOf("sendMessage", "b", "--", "please", "rerun", "with", "--wait")).toMatchObject({
      text: { kind: "words", text: "please rerun with --wait" },
      isWait: false,
    });
    expect(commandOf("sendMessage", "b", "hello", "--", "--wait", "--idempotency-key", "k1")).toMatchObject({
      text: { kind: "words", text: "hello --wait --idempotency-key k1" },
      isWait: false,
      idempotencyKey: undefined,
    });
  });
});

describe("sendKey", () => {
  test("a key the CLI cannot type is refused before anything is sent", () => {
    expect(commandOf("sendKey", "b", "Escape")).toEqual({ name: "sendKey", seat: "b", key: "Escape" });
    expect(reasonOf("sendKey", "b", "Hyper")).toContain("unknown key Hyper");
  });

  test("a chord on a character that is not ASCII is refused, not typed as the letter it upper-cases to", () => {
    expect(commandOf("sendKey", "b", "C-c")).toEqual({ name: "sendKey", seat: "b", key: "C-c" });
    for (const key of ["C-ß", "C-ı", "C-ſ", "M-é"]) {
      expect(reasonOf("sendKey", "b", key)).toContain(`unknown key ${key}`);
    }
  });
});

describe("attach", () => {
  test("keeps its flags, and --unsafe-raw stays accepted", () => {
    expect(commandOf("attach", "b", "--raw")).toEqual({
      name: "attach",
      seat: "b",
      attach: { isRawTransport: true, isSafeRender: false },
    });
    expect(commandOf("attach", "b", "--safe", "--unsafe-raw")).toMatchObject({
      attach: { isRawTransport: true, isSafeRender: true },
    });
    expect(reasonOf("attach")).toBe("missing <seat>");
  });
});

describe("done's result text", () => {
  test("only a lone - reads standard input, so a bare done never waits on an open pipe", () => {
    expect(commandOf("done", "-")).toMatchObject({ text: { kind: "stdin" } });
    expect(commandOf("done", "all", "green")).toMatchObject({ text: { kind: "words", text: "all green" } });
    expect(reasonOf("done")).toBe("no result text: give the words, - for standard input, or --result-file");
    expect(reasonOf("done", "--work-id", "task-1")).toStartWith("no result text:");
  });
});
