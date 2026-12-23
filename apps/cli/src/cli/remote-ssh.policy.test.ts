import { describe, expect, test } from "bun:test";
import { remoteInvocationOf, sshCommandOf, withoutSeatdAuthority } from "./remote-ssh.policy.ts";

const HOST = "operator@fleet-host";

describe("SSH is selected outside literal program arguments and message bodies", () => {
  const localRows = [
    ["seat", ["claude", "--remote", HOST]],
    ["seat", ["--name", "--remote", "claude"]],
    ["seat", ["--", "--remote", HOST]],
    ["seatd", ["sendMessage", "worker", "literal text", "--remote", HOST]],
    ["seatd", ["inbox", "send", "worker", "deploy", "--remote", HOST]],
    ["seatd", ["inbox", "send", "--from", "lead", "worker", "see", `--remote=${HOST}`, "in the docs"]],
    ["seatd", ["--color", "never", "sendMessage", "worker", "deploy", "--remote", HOST]],
    ["seatd", ["--color=never", "sendMessage", "worker", "deploy", "--remote", HOST]],
    ["seatd", ["--unknown", "sendMessage", "worker", "deploy", "--remote", HOST]],
    ["seatd", ["start", "worker", "--provider", "--remote", "claude"]],
    ["seatd", ["start", "worker", "--", "--remote", HOST]],
    ["seatd", ["workflow", "build", "--remote", "-o", "plan.json"]],
    ["seatd", ["workflow", "show", `--remote=${HOST}`]],
    ["seatd", ["workspace", "attach", "desk", "--window", "--remote"]],
    ["seatd", ["workspace", "pane-launch", "desk", "pane", "new-seat", "--", "program", "--remote", HOST]],
  ] as const;
  for (const [program, argv] of localRows) {
    test(`${program} ${JSON.stringify(argv)} stays local`, () => {
      expect(remoteInvocationOf({ program, argv, isStdinTty: true })).toEqual({ kind: "local" });
    });
  }

  test("only a leading remote selector belongs to seatd, not the workflow client", () => {
    const argv = ["workflow", "check", "--remote=plan"];
    expect(
      remoteInvocationOf({ program: "seatd", argv: ["--remote", HOST, ...argv], isStdinTty: true }),
    ).toEqual({
      kind: "remote",
      program: "seatd",
      destination: HOST,
      argv,
      isTty: false,
    });
  });

  test("only the transport selector is removed; every other word remains identical", () => {
    const args = [
      "--name",
      "x",
      "claudex",
      "first\nsecond",
      "quotes ' \" ; > < & ` $(literal)",
      "",
      "--remote",
      "literal",
    ];
    const selected = remoteInvocationOf({
      program: "seat",
      argv: ["--remote", HOST, ...args],
      isStdinTty: true,
    });
    expect(selected).toEqual({ kind: "remote", program: "seat", destination: HOST, argv: args, isTty: true });
  });
});

describe("SSH is selected after a leading global option", () => {
  test("a selector after a leading --color is accepted, and the choice is kept for the far side", () => {
    expect(
      remoteInvocationOf({
        program: "seatd",
        argv: ["--color", "never", "--remote", HOST, "list"],
        isStdinTty: false,
      }),
    ).toMatchObject({ kind: "remote", destination: HOST, argv: ["--color", "never", "list"] });
  });

  test("a selector after the seatd command and before its free-form tail is accepted", () => {
    const argv = ["start", "x", "--provider", "claude", "--remote", HOST, "--", "--remote", "literal"];
    expect(remoteInvocationOf({ program: "seatd", argv, isStdinTty: true })).toMatchObject({
      kind: "remote",
      argv: ["start", "x", "--provider", "claude", "--", "--remote", "literal"],
    });
  });
});

describe("SSH terminal allocation", () => {
  const rows = [
    ["seat", ["claude"], true, true],
    ["seat", ["claude"], false, false],
    ["seat", ["--detach", "htop"], true, false],
    ["seat", ["--json", "htop"], true, false],
    ["seat", ["--help"], true, false],
    ["seatd", ["attach", "x", "--read-only"], true, true],
    ["seatd", ["attach", "x"], false, true],
    ["seatd", ["start", "x", "--attach", "--", "--json"], true, true],
    ["seatd", ["--json", "list"], true, false],
    ["seatd", ["list"], true, false],
    ["seatd", ["sendMessage", "x", "-"], true, false],
    ["seatd", ["future-verb", "literal"], true, false],
    ["seatd", ["workspace", "attach", "desk"], true, true],
    ["seatd", ["workspace", "attach", "desk", "--read-only"], false, true],
    ["seatd", ["--root", "/remote/state", "workspace", "attach", "desk", "--window", "main"], true, true],
    ["seatd", ["workspace", "list"], true, false],
    ["seatd", ["workspace", "attach", "desk", "--help"], true, false],
    ["seatd", ["workspace", "attach", "desk", "--json"], true, false],
  ] as const;
  for (const [program, args, isStdinTty, isTty] of rows) {
    test(`${program} ${JSON.stringify(args)} allocates tty=${isTty}`, () => {
      const selected = remoteInvocationOf({ program, argv: [`--remote=${HOST}`, ...args], isStdinTty });
      expect(selected).toMatchObject({ kind: "remote", isTty });
      if (selected.kind !== "remote") {
        throw new Error("not remote");
      }
      let allocation = "-T";
      if (isTty) {
        allocation = "-tt";
      }
      expect(sshCommandOf(selected).slice(0, -1)).toEqual(["ssh", allocation, "--", HOST]);
    });
  }
});

test("missing, option-shaped and duplicate destinations are rejected before SSH starts", () => {
  for (const args of [
    ["--remote"],
    ["--remote="],
    ["--remote", "-oProxyCommand=bad"],
    ["--remote", HOST, "--remote", HOST],
  ]) {
    expect(
      remoteInvocationOf({ program: "seatd", argv: ["--json", ...args], isStdinTty: false }),
    ).toMatchObject({ kind: "usage", isJson: true });
  }
});

test("neither spelling of attempt leases can launch SSH", () => {
  for (const command of ["attempt-leases", "attemptLeases"]) {
    expect(
      remoteInvocationOf({
        program: "seatd",
        argv: ["--remote", HOST, command, "inspect"],
        isStdinTty: false,
      }),
    ).toMatchObject({ kind: "usage" });
  }
});

test("task signal operations never leave the local machine", () => {
  for (const command of ["task-signals", "taskSignals"]) {
    expect(
      remoteInvocationOf({
        program: "seatd",
        argv: ["--remote", HOST, command, "demo", "disable", "--json"],
        isStdinTty: false,
      }),
    ).toMatchObject({ kind: "usage", isJson: true });
  }
});

test("NUL cannot enter an SSH argument", () => {
  expect(
    remoteInvocationOf({
      program: "seat",
      argv: ["--remote", HOST, "program", "a\u0000b"],
      isStdinTty: false,
    }),
  ).toMatchObject({ kind: "usage" });
});

test("SSH keeps its native authentication environment while local seat authority stays local", () => {
  const native = Object.fromEntries([
    ["PATH", "/client/bin"],
    ["SSH_AUTH_SOCK", "/agent/socket"],
    ["SSH_ASKPASS", "/askpass"],
  ]);
  const local = Object.fromEntries([
    ["SEATD_SEAT_TOKEN", "secret"],
    ["TORAD_SEAT_TOKEN", "legacy-secret"],
    ["SEATD_ROOT", "/local/root"],
    ["SEATD_SEAT_PATH", "/codex-app/bin"],
  ]);
  expect(withoutSeatdAuthority({ ...native, ...local })).toEqual(native);
});

test("SSH withholds every seatd variable under every name, as a pipe seat's program is withheld them", () => {
  const seatd = Object.fromEntries(
    [
      "SEATD_SEAT",
      "TORAD_SEAT",
      "TORAD_SEAT_MODEL",
      "SEATD_ATTACH_TOKEN",
      "TORAD_ATTACH_TOKEN",
      "TORAD_ATTACH_PREFIX",
      "TORAD_ATTACH_SIZE_FILE",
      "TORAD_FLEET_ROOT",
      "TORAD_SEATD_MAX_SEATS",
      "TORAD_SEAT_MEMORY_MAX",
    ].map((name) => [name, "local"]),
  );
  // The former seat and attach families stay withheld whole, a name seatd never defined included.
  const families = Object.fromEntries([
    ["TORAD_SEATS_X", "local"],
    ["TORAD_ATTACH_X", "local"],
  ]);
  // The role token's former name passes, as it always has here.
  const others = Object.fromEntries([
    ["TORAD_ROLE_TOKEN", "local"],
    ["TORAD_RUN", "1"],
    ["PATH", "/client/bin"],
  ]);
  expect(withoutSeatdAuthority({ ...seatd, ...families, ...others })).toEqual(others);
});

test("SSH single-pass quoting keeps backslashes and single quotes outside quoted spans for POSIX and fish", () => {
  expect(
    sshCommandOf({
      kind: "remote",
      program: "seatd",
      destination: HOST,
      argv: ["sendMessage", "x", "a\\b'c"],
      isTty: false,
    }),
  ).toEqual(["ssh", "-T", "--", HOST, "exec 'seatd' 'sendMessage' 'x' 'a'\\\\'b'\\''c'"]);
});
