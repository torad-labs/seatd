import { describe, expect, test } from "bun:test";
import { withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import { remoteInvocationOf, sshCommandOf } from "./remote-ssh.policy.ts";

const HOST = "operator@fleet-host";

const localRows = [
  ["seat", ["claude", "--remote", HOST]],
  ["seat", ["--name", "--remote", "claude"]],
  ["seat", ["--", "--remote", HOST]],
  ["seatd", ["sendMessage", "worker", "literal text", "--remote", HOST]],
  ["seatd", ["send", "worker", "deploy", "--remote", HOST]],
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
test("a selector inside an operand, a flag value or a literal tail cannot start SSH", () => {
  for (const [program, argv] of localRows) {
    expect(
      remoteInvocationOf({ program, argv, isStdinTty: true }),
      `${program} ${JSON.stringify(argv)}`,
    ).toEqual({ kind: "local" });
  }
});

test("strips just the transport selector before the program, workflow or provider takes over", () => {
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
  const workflow = ["workflow", "check", "--remote=plan"];
  for (const [program, argv, forwarded, isStdinTty, isTty] of [
    ["seat", ["--remote", HOST, ...args], args, true, true],
    ["seatd", ["--remote", HOST, ...workflow], workflow, true, false],
    ["seatd", ["--color", "never", "--remote", HOST, "list"], ["--color", "never", "list"], false, false],
    ["seatd", ["--remote", HOST, "send", "x", "hi"], ["sendMessage", "x", "hi"], false, false],
    [
      "seatd",
      ["start", "x", "--provider", "claude", "--remote", HOST, "--", "--remote", "literal"],
      ["start", "x", "--provider", "claude", "--", "--remote", "literal"],
      true,
      false,
    ],
  ] as const) {
    expect(remoteInvocationOf({ program, argv, isStdinTty }), JSON.stringify(argv)).toEqual({
      kind: "remote",
      program,
      destination: HOST,
      argv: forwarded,
      isTty,
    });
  }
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
  test("ssh allocates a terminal only for interactive invocations", () => {
    for (const [program, args, isStdinTty, isTty] of rows) {
      const label = `${program} ${JSON.stringify(args)}, stdin TTY=${isStdinTty}`;
      const selected = remoteInvocationOf({ program, argv: [`--remote=${HOST}`, ...args], isStdinTty });
      if (selected.kind !== "remote") {
        throw new Error(`${label}: ${JSON.stringify(selected)}`);
      }
      expect(selected.isTty, label).toBe(isTty);
      let allocation = "-T";
      if (isTty) {
        allocation = "-tt";
      }
      expect(sshCommandOf(selected).slice(0, -1), label).toEqual(["ssh", allocation, "--", HOST]);
    }
  });
});

test("only complete SSH selectors and NUL-free arguments reach the transport", () => {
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
  expect(
    remoteInvocationOf({
      program: "seat",
      argv: ["--remote", HOST, "program", "a\u0000b"],
      isStdinTty: false,
    }),
  ).toMatchObject({ kind: "usage" });
});

test("both spellings of local-only attempt leases and task signals refuse remote dispatch", () => {
  for (const [name, alias, args, isJson] of [
    ["attempt-leases", "attemptLeases", ["inspect"], false],
    ["task-signals", "taskSignals", ["demo", "disable", "--json"], true],
  ] as const) {
    for (const command of [name, alias]) {
      const argv = ["--remote", HOST, command, ...args];
      expect(remoteInvocationOf({ program: "seatd", argv, isStdinTty: false }), command).toMatchObject({
        kind: "usage",
        isJson,
      });
    }
  }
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
  ]);
  const retained = { ...native, ...others };
  expect(withoutSeatdOwn({ ...local, ...seatd, ...families, ...retained })).toEqual(retained);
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
