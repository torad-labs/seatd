import { expect, test } from "bun:test";
import { cliCommand, pipedRemote, sshFixture } from "./_remote-ssh-fixture.ts";

const HOST = "operator@isolated-transport";
const TTY_DEADLINE_MS = 5000;
const LINE_BREAK = /\r?\n/u;

test("seat forwards literal argv and keeps remote PATH only when --remote is a selector, not a name", async () => {
  await using fixture = await sshFixture();
  const local = await pipedRemote(fixture, "seat", {
    args: ["--json", "--name", `--remote=${HOST}`, "claude"],
  });
  // Only the remote stand-in echoes its SSH arguments.
  expect(local.out).not.toContain("isolated-transport");
  expect(local.code).not.toBe(0);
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
  [["send-keys", "builder-a", "Enter", "--remote", HOST], "unknown option --remote"],
  [["inbox", "send", "builder-a", "please", "deploy", "--remote", HOST], "--remote follows the message text"],
] as const;

for (const [args, reason] of LOCAL_ALIASES) {
  test(`${args[0]} does not start SSH when --remote is text or a missing flag value`, async () => {
    await using fixture = await sshFixture();
    const result = await pipedRemote(fixture, "seatd", { args });
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain(reason);
  });
}

test("only a selector before the message text starts SSH, translating just the command name", async () => {
  await using fixture = await sshFixture();
  const local = await pipedRemote(fixture, "seatd", {
    args: ["send-message", "builder-a", "please", "test", "with", "--remote", HOST, "and", "report"],
  });
  expect(local).toMatchObject({ code: 2, out: "", err: expect.stringContaining("unknown option --remote") });
  const result = await pipedRemote(fixture, "seatd", {
    args: [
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
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    argv: ["--color", "never", "--no-color", "sendMessage", "send-message", "--", "send-message"],
  });
});

test("read-screen can be a remote help topic but --remote cannot supply its missing hash", async () => {
  await using fixture = await sshFixture();
  const local = await pipedRemote(fixture, "seatd", {
    args: ["read-screen", "builder-a", "--since", "--remote", HOST],
  });
  expect(local).toMatchObject({ code: 2, out: "", err: expect.stringContaining("--since needs a value") });
  const result = await pipedRemote(fixture, "seatd", {
    args: ["help", "--remote", HOST, "read-screen"],
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ argv: ["help", "readScreen"] });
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

for (const program of ["seat", "seatd"] as const) {
  test(`${program} interactive viewing receives a TTY and relays terminal input`, async () => {
    await using fixture = await sshFixture({ isInteractive: true });
    let argv = ["attach", "x", "--read-only"];
    if (program === "seat") {
      argv = ["htop"];
    }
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
    expect(code).toBe(0);
    const line = output.split(LINE_BREAK).find((candidate) => candidate.startsWith("{"));
    expect(line).toBeDefined();
    const received = JSON.parse(line ?? "null");
    expect(received).toMatchObject({ program, argv, isTty: true, input: "terminal-input\n" });
    expect(received.ssh.slice(0, -1)).toEqual(["-tt", "--", HOST]);
  });
}
