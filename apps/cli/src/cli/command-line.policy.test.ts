import { describe, expect, test } from "bun:test";
import { CWD, commandOf, parse, reasonOf } from "./_command-line-fixtures.ts";
import { parseAttachInvocation } from "./args.policy.ts";

describe("declare", () => {
  test("declare requires a provider but defaults the working folder to the caller's cwd", () => {
    expect(commandOf("declare", "builder-a", "--provider", "claude")).toStrictEqual({
      name: "declare",
      request: { seat: "builder-a", provider: "claude", workDir: CWD },
    });
    expect(reasonOf("declare", "builder-a")).toBe("declare needs --provider");
    expect(commandOf("declare", "b", "--provider", "claude", "--work-dir", "/abs//dir/")).toMatchObject({
      request: { workDir: "/abs/dir" },
    });
  });

  test("a relative declaration keeps local settings separate from the provider's argv", () => {
    expect(
      commandOf(
        "declare",
        "local-a",
        "--provider",
        "local",
        "--work-dir",
        "../other/./x",
        "--group=space",
        "--model",
        "m",
        "--effort=low",
        "--harness-session",
        "sess-1",
        "--endpoint",
        "http://127.0.0.1:8080/v1",
        "--",
        "--model",
        "-x",
      ),
    ).toEqual({
      name: "declare",
      request: {
        seat: "local-a",
        provider: "local",
        workDir: "/work/other/x",
        group: "space",
        model: "m",
        effort: "low",
        extraArgs: ["--model", "-x"],
        harnessSessionId: "sess-1",
        endpoint: "http://127.0.0.1:8080/v1",
      },
    });
  });
});

describe("start", () => {
  test("start leaves omitted fields alone, clears argv with -- and rejects declare-only overrides", () => {
    expect(commandOf("start", "b")).toStrictEqual({
      name: "start",
      request: { seat: "b" },
      attach: undefined,
    });
    expect(
      commandOf("start", "b", "--provider", "codex", "--session", "s-1", "--group=space", "--"),
    ).toStrictEqual({
      name: "start",
      request: { seat: "b", provider: "codex", resumeSessionId: "s-1", group: "space", extraArgs: [] },
      attach: undefined,
    });
    expect(reasonOf("start", "b", "--endpoint", "http://127.0.0.1:8080")).toBe("unknown option --endpoint");
    expect(reasonOf("start", "b", "--harness-session", "s")).toBe("unknown option --harness-session");
    expect(reasonOf("start", "b", "--model", "--effort", "x")).toBe("--model needs a value");
    expect(reasonOf("stop", "b", "--")).toBe("unexpected -- ; this command takes no extra arguments");
  });
});

test("optional identifiers belong to the selected seat and are not synthesized when omitted", () => {
  for (const name of ["resume", "restart"] as const) {
    expect(commandOf(name, "b")).toStrictEqual({ name, seat: "b", sessionId: undefined });
    expect(commandOf(name, "b", "--session=abc")).toEqual({ name, seat: "b", sessionId: "abc" });
  }
});

test("read-screen passes on the hash of the screen the caller last saw", () => {
  expect(commandOf("read-screen", "b", "--since", "9f2c")).toEqual({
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

describe("capture and attach", () => {
  test("capture parses a bounded number of retained rows", () => {
    expect(commandOf("capture", "builder-a", "--lines", "200")).toEqual({
      name: "capture",
      seat: "builder-a",
      lines: 200,
    });
    const range = "capture --lines must be an integer from 1 to 10000";
    expect(reasonOf("capture", "builder-a", "--lines", "-1")).toBe(range);
    expect(reasonOf("capture", "builder-a", "--lines", "10001")).toBe(range);
  });

  test("attach, start --attach and seatd-attach agree on raw and safe transport; read-only stays a viewport", () => {
    const seat = "builder-a";
    const raw = { isRawTransport: true, isSafeRender: false };
    const safe = { ...raw, isSafeRender: true };
    const readOnly = { isRawTransport: false, isSafeRender: false, isReadOnly: true };
    const standalone = (...flags: string[]): ReturnType<typeof parseAttachInvocation> =>
      parseAttachInvocation(["bun", "seatd-attach", ...flags, seat]);
    expect(standalone()).toEqual({ seat, ...raw });
    expect(standalone("--raw")).toEqual({ seat, ...raw });
    expect(standalone("--safe")).toEqual({ seat, ...safe });

    const attach = { name: "attach", seat, attach: raw } as const;
    expect(commandOf("attach", seat)).toEqual(attach);
    expect(commandOf("attach", seat, "--raw")).toEqual(attach);
    expect(commandOf("attach", seat, "--safe", "--unsafe-raw")).toEqual({ ...attach, attach: safe });
    expect(commandOf("attach", seat, "--read-only")).toEqual({ ...attach, attach: readOnly });
    expect(commandOf("attach", seat, "--read-only", "--raw")).toEqual({ ...attach, attach: readOnly });

    const start = ["start", seat];
    expect(commandOf(...start, "--attach", "--safe")).toMatchObject({ attach: safe });
    expect(commandOf(...start, "--attach", "--read-only")).toMatchObject({ attach: readOnly });
    expect(
      commandOf(...start, "--attach", "--env", "APP=value", "--", "--env", "APP=argument"),
    ).toMatchObject({
      attach: raw,
      request: { env: Object.fromEntries([["APP", "value"]]), extraArgs: ["--env", "APP=argument"] },
    });
    expect(reasonOf(...start, "--raw")).toBe("--raw, --safe and --read-only only apply with --attach");
    expect(reasonOf("--json", ...start, "--attach")).toBe(
      "--json cannot be combined with an attached terminal",
    );
  });
});
