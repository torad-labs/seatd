import { expect, test } from "bun:test";
import { cliCommand, pipedRemote, sshFixture } from "./_remote-ssh-fixture.ts";

const HOST = "operator@isolated-transport";
const TTY_DEADLINE_MS = 5000;
const LINE_BREAK = /\r?\n/u;

test("seat forwards literal argv to the remotely installed seat and leaves PATH remote", async () => {
  await using fixture = await sshFixture();
  const argv = [
    "--json",
    "--name",
    "x",
    "--root",
    "/remote/root",
    "claudex",
    "a\nsecond line",
    "one' two\" ; > < & ` $(literal)",
    "",
    "λ😀",
    "--remote",
    "literal-provider-flag",
  ];
  const result = await pipedRemote(fixture, "seat", { args: ["--remote", HOST, ...argv] });
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  const received = JSON.parse(result.out);
  expect(received).toMatchObject({
    program: "seat",
    argv,
    path: fixture.remotePath,
    hasLocalToken: false,
    hasSeatPathOverride: false,
    sshHasLocalToken: false,
    sshHasSeatPath: false,
    isTty: false,
  });
  expect(received.ssh.slice(0, -1)).toEqual(["-T", "--", HOST]);
  expect(received.ssh.at(-1)).not.toContain("/codex-app-only/bin");
});

test("seatd JSON and stdin use pipes and retain the remote command's exact exit status", async () => {
  const exitCode = 23;
  await using fixture = await sshFixture({ exitCode });
  const input = "one line\nnext line; $(not evaluated)\n";
  const argv = ["--json", "sendMessage", "x", "--wait", "-"];
  const result = await pipedRemote(fixture, "seatd", { args: ["--remote", HOST, ...argv], input });
  expect(result.code).toBe(exitCode);
  expect(result.err).toBe("native SSH stderr preserved\n");
  expect(JSON.parse(result.out)).toMatchObject({
    program: "seatd",
    argv,
    input,
    isTty: false,
    path: fixture.remotePath,
  });
});

const LOCAL_ALIASES = [
  [
    ["send-message", "builder-a", "please", "test", "with", "--remote", HOST, "and", "report"],
    "unknown option --remote",
  ],
  [["send-keys", "builder-a", "Enter", "--remote", HOST], "unknown option --remote"],
  [["inbox", "send", "builder-a", "please", "deploy", "--remote", HOST], "--remote follows the message text"],
  [["read-screen", "builder-a", "--since", "--remote", HOST], "--since needs a value"],
] as const;

test("a selector consumed as an operand or flag value on seat or seatd never starts SSH", async () => {
  await using fixture = await sshFixture();
  for (const [args, reason] of LOCAL_ALIASES) {
    const result = await pipedRemote(fixture, "seatd", { args });
    expect(result, args.join(" ")).toEqual({ code: 2, out: "", err: expect.stringContaining(reason) });
  }
  const local = await pipedRemote(fixture, "seat", {
    args: ["--json", "--name", `--remote=${HOST}`, "claude"],
  });
  // The far side's stand-in answers on stdout with what SSH carried; nothing reached it.
  expect(local.out).not.toContain("isolated-transport");
  expect(local.code).not.toBe(0);
});

test("SSH forwards command and help topic names in their legacy spelling without rewriting operands", async () => {
  await using fixture = await sshFixture();
  for (const [args, forwarded] of [
    [
      [
        "--color",
        "never",
        "--no-color",
        "send-message",
        "send-message",
        "--remote",
        HOST,
        "--",
        "send-message",
      ],

      ["--color", "never", "--no-color", "sendMessage", "send-message", "--", "send-message"],
    ],
    [
      ["help", "--remote", HOST, "read-screen"],
      ["help", "readScreen"],
    ],
  ] as const) {
    const result = await pipedRemote(fixture, "seatd", { args });
    expect(result.code, args.join(" ")).toBe(0);
    expect(JSON.parse(result.out), args.join(" ")).toMatchObject({ argv: forwarded });
  }
});

test("seatd SSH usage failures include a null suggestion in JSON", async () => {
  await using fixture = await sshFixture();
  const result = await pipedRemote(fixture, "seatd", { args: ["--json", "--remote"] });
  expect(result.code).toBe(2);
  expect(JSON.parse(result.out)).toEqual({
    ok: false,
    command: null,
    error: "USAGE",
    reason: "--remote needs an SSH destination",
    suggestion: null,
  });
});

test("both interactive entry points allocate a remote TTY and relay terminal input", async () => {
  for (const [program, argv] of [
    ["seat", ["htop"]],
    ["seatd", ["attach", "x", "--read-only"]],
  ] as const) {
    await using fixture = await sshFixture({ isInteractive: true });
    let output = "";
    let wasSent = false;
    const child = Bun.spawn([...cliCommand(program, ["--remote", HOST, ...argv])], {
      env: fixture.env,
      terminal: {
        cols: 80,
        rows: 24,
        data: (terminal: Bun.Terminal, bytes: Uint8Array): void => {
          output += new TextDecoder().decode(bytes);
          if (!wasSent && output.includes("REMOTE_READY")) {
            wasSent = true;
            terminal.write("terminal-input\r");
          }
        },
      },
    });
    const deadline = setTimeout(() => child.kill(), TTY_DEADLINE_MS);
    const code = await child.exited;
    clearTimeout(deadline);
    child.terminal?.close();
    expect(code, program).toBe(0);
    const line = output.split(LINE_BREAK).find((candidate) => candidate.startsWith("{"));
    expect(line, program).toBeDefined();
    const received = JSON.parse(line ?? "null");
    expect(received, program).toMatchObject({ program, argv, isTty: true, input: "terminal-input\n" });
    expect(received.ssh.slice(0, -1), program).toEqual(["-tt", "--", HOST]);
  }
});
