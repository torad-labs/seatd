import { describe, expect, test } from "bun:test";
import { CWD, commandOf, parse, reasonOf } from "./_command-line-fixtures.ts";

describe("global options", () => {
  test("--json and --root are read wherever they sit before a bare --", () => {
    for (const argv of [
      ["--json", "--root", "/r", "list"],
      ["list", "--json", "--root=/r"],
      ["--root", "/r", "list", "--json"],
    ]) {
      const line = parse(...argv);
      expect(line).toMatchObject({ kind: "run", options: { isJson: true, root: "/r" } });
    }
  });

  test("--root without a folder is a usage failure", () => {
    expect(reasonOf("list", "--root")).toBe("--root needs a folder");
    expect(reasonOf("--root", "--json", "list")).toBe("--root needs a folder");
    expect(reasonOf("list", "--root", "")).toBe("--root needs a folder");
    expect(reasonOf("list", "--root=")).toBe("--root needs a folder");
  });

  test("a usage failure from a malformed global option still knows the --json the caller gave, wherever it sits", () => {
    for (const argv of [
      ["list", "--json", "--root", ""],
      ["list", "--root", "", "--json"],
      ["--json", "list", "--root="],
      ["list", "--root", "--json"],
      ["--root", "--json", "list"],
      ["sendMessage", "b", "--json", "--root", "", "hi"],
    ]) {
      expect(parse(...argv)).toMatchObject({
        kind: "usage",
        options: { isJson: true },
        reason: "--root needs a folder",
      });
    }
    expect(parse("list", "--root", "")).toMatchObject({ kind: "usage", options: { isJson: false } });
  });

  test("-h, --help and help ask for usage, for one command or all", () => {
    expect(parse("--help")).toMatchObject({ kind: "help", command: undefined });
    expect(parse("-h")).toMatchObject({ kind: "help", command: undefined });
    expect(parse("start", "--help")).toMatchObject({ kind: "help", command: "start" });
    expect(parse("help", "sendKey")).toMatchObject({ kind: "help", command: "sendKey" });
    expect(reasonOf("help", "nonsense")).toBe("unknown command nonsense");
  });

  test("no command and an unknown command are usage failures", () => {
    expect(reasonOf()).toBe("missing command");
    expect(reasonOf("frobnicate")).toBe("unknown command frobnicate");
  });
});

describe("declare", () => {
  test("declare defaults the working folder to the caller's cwd and resolves a relative one", () => {
    expect(commandOf("declare", "builder-a", "--provider", "claude")).toEqual({
      name: "declare",
      request: { seat: "builder-a", provider: "claude", workDir: CWD },
    });
    expect(
      commandOf("declare", "builder-a", "--provider", "codex", "--work-dir", "../other/./x"),
    ).toMatchObject({
      request: { workDir: "/work/other/x" },
    });
    expect(commandOf("declare", "b", "--provider", "claude", "--work-dir", "/abs//dir/")).toMatchObject({
      request: { workDir: "/abs/dir" },
    });
  });

  test("declare needs a provider", () => {
    expect(reasonOf("declare", "builder-a")).toBe("declare needs --provider");
  });

  test("declare carries the harness session and a local seat's endpoint when given, and leaves them out otherwise", () => {
    expect(
      commandOf(
        "declare",
        "local-a",
        "--provider",
        "local",
        "--harness-session",
        "sess-1",
        "--endpoint",
        "http://127.0.0.1:8080/v1",
      ),
    ).toEqual({
      name: "declare",
      request: {
        seat: "local-a",
        provider: "local",
        workDir: CWD,
        harnessSessionId: "sess-1",
        endpoint: "http://127.0.0.1:8080/v1",
      },
    });
    expect(commandOf("declare", "b", "--provider", "claude")).toEqual({
      name: "declare",
      request: { seat: "b", provider: "claude", workDir: CWD },
    });
  });
});

describe("what follows a bare -- on declare and start", () => {
  test("what follows a bare -- is the provider's extra arguments, and a bare -- alone clears them", () => {
    expect(
      commandOf(
        "declare",
        "b",
        "--provider",
        "claude",
        "--model",
        "m",
        "--effort",
        "low",
        "--",
        "--flag",
        "-x",
      ),
    ).toEqual({
      name: "declare",
      request: {
        seat: "b",
        provider: "claude",
        workDir: CWD,
        model: "m",
        effort: "low",
        extraArgs: ["--flag", "-x"],
      },
    });
    expect(commandOf("start", "b", "--")).toMatchObject({ request: { extraArgs: [] } });
    expect(commandOf("start", "b")).toEqual({ name: "start", request: { seat: "b" }, attach: undefined });
  });
});

describe("start", () => {
  test("the harness session and the endpoint are declare's alone, and start refuses them", () => {
    expect(reasonOf("start", "b", "--endpoint", "http://127.0.0.1:8080")).toBe("unknown option --endpoint");
    expect(reasonOf("start", "b", "--harness-session", "s")).toBe("unknown option --harness-session");
  });

  test("start passes only what was given, so a stored value is never overwritten by a default", () => {
    const command = commandOf("start", "b", "--provider", "codex", "--session", "s-1");
    expect(command).toEqual({
      name: "start",
      request: { seat: "b", provider: "codex", resumeSessionId: "s-1" },
      attach: undefined,
    });
  });

  test("start --attach defaults to raw; --raw remains compatible and --safe needs --attach", () => {
    expect(commandOf("start", "b", "--attach")).toMatchObject({
      attach: { isRawTransport: true, isSafeRender: false },
    });
    expect(commandOf("start", "b", "--attach", "--raw")).toMatchObject({
      attach: { isRawTransport: true, isSafeRender: false },
    });
    expect(commandOf("start", "b", "--attach", "--safe")).toMatchObject({
      attach: { isRawTransport: true, isSafeRender: true },
    });
    expect(commandOf("start", "b", "--attach", "--read-only")).toMatchObject({
      attach: { isRawTransport: false, isSafeRender: false, isReadOnly: true },
    });
    expect(reasonOf("start", "b", "--raw")).toBe("--raw and --safe only apply with --attach");
    expect(reasonOf("--json", "start", "b", "--attach")).toBe(
      "--json cannot be combined with an attached terminal",
    );
  });

  test("an option given twice, an option without a value and an unknown option are usage failures", () => {
    expect(reasonOf("start", "b", "--model", "a", "--model", "b")).toBe("--model was given twice");
    expect(reasonOf("start", "b", "--model")).toBe("--model needs a value");
    expect(reasonOf("start", "b", "--model", "--effort", "x")).toBe("--model needs a value");
    expect(reasonOf("start", "b", "--bogus")).toBe("unknown option --bogus");
    expect(reasonOf("stop", "b", "--")).toBe("unexpected -- ; this command takes no extra arguments");
  });
});

describe("operands", () => {
  test("a missing or extra operand is a usage failure that names it", () => {
    expect(reasonOf("stop")).toBe("missing <seat>");
    expect(reasonOf("sendKey", "alpha")).toBe("missing <key>");
    expect(reasonOf("deliveryStatus")).toBe("missing <messageId>");
    expect(reasonOf("list", "extra")).toBe("unexpected argument extra");
  });

  test("resume and restart take an optional session id", () => {
    expect(commandOf("resume", "b")).toEqual({ name: "resume", seat: "b", sessionId: undefined });
    expect(commandOf("restart", "b", "--session=abc")).toEqual({
      name: "restart",
      seat: "b",
      sessionId: "abc",
    });
  });

  test("readScreen takes the hash the caller already has", () => {
    expect(commandOf("readScreen", "b", "--since", "9f2c")).toEqual({
      name: "readScreen",
      seat: "b",
      sinceHash: "9f2c",
    });
  });

  test("subscribe supports single seat, --group, and --all and rejects conflicting targets", () => {
    expect(commandOf("subscribe", "b")).toEqual({
      name: "subscribe",
      target: { kind: "seat", seat: "b" },
      isUntilStdinCloses: false,
    });
    expect(commandOf("subscribe", "b", "--until-stdin-closes")).toEqual({
      name: "subscribe",
      target: { kind: "seat", seat: "b" },
      isUntilStdinCloses: true,
    });
    expect(commandOf("subscribe", "--group", "workers")).toEqual({
      name: "subscribe",
      target: { kind: "group", group: "workers" },
      isUntilStdinCloses: false,
    });
    expect(commandOf("subscribe", "--all", "--until-stdin-closes")).toEqual({
      name: "subscribe",
      target: { kind: "all" },
      isUntilStdinCloses: true,
    });
    expect(parse("subscribe")).toMatchObject({ kind: "usage" });
    expect(parse("subscribe", "a", "b")).toMatchObject({ kind: "usage" });
    expect(parse("subscribe", "a", "--group", "workers")).toMatchObject({ kind: "usage" });
    expect(parse("subscribe", "a", "--all")).toMatchObject({ kind: "usage" });
    expect(parse("subscribe", "--group", "workers", "--all")).toMatchObject({ kind: "usage" });
  });
});

describe("capture and read-only attach", () => {
  test("capture parses a bounded number of retained rows", () => {
    expect(commandOf("capture", "builder-a", "--lines", "200")).toEqual({
      name: "capture",
      seat: "builder-a",
      lines: 200,
    });
    expect(parse("capture", "builder-a", "--lines", "-1")).toMatchObject({ kind: "usage" });
    expect(parse("capture", "builder-a", "--lines", "10001")).toMatchObject({ kind: "usage" });
  });

  test("read-only attach stays a viewport while normal attach defaults to raw", () => {
    expect(commandOf("attach", "builder-a", "--read-only")).toEqual({
      name: "attach",
      seat: "builder-a",
      attach: { isRawTransport: false, isSafeRender: false, isReadOnly: true },
    });
    expect(commandOf("attach", "builder-a", "--read-only", "--raw")).toEqual({
      name: "attach",
      seat: "builder-a",
      attach: { isRawTransport: false, isSafeRender: false, isReadOnly: true },
    });
    expect(commandOf("attach", "builder-a")).toEqual({
      name: "attach",
      seat: "builder-a",
      attach: { isRawTransport: true, isSafeRender: false },
    });
    expect(commandOf("attach", "builder-a", "--raw")).toEqual({
      name: "attach",
      seat: "builder-a",
      attach: { isRawTransport: true, isSafeRender: false },
    });
  });
});
