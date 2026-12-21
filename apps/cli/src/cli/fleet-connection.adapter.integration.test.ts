import { afterAll, describe, expect, test } from "bun:test";
import { placeRoot } from "@seatd/client/root-finder";
import { testsOn } from "@seatd/host/_platform-tests";
import { startWaitDaemon } from "../commands/_wait-daemon.ts";
import { hostPlatform } from "../composition/platform.ts";
import type { Environment } from "./cli-environment.types.ts";
import { startDaemonHint } from "./doctor-remediation.policy.ts";
import { type CliFailure, EXIT_CODE } from "./exit-codes.policy.ts";
import { connectToDaemon, findToken } from "./fleet-connection.adapter.ts";
import { runSeatd } from "./seatd-run.service.ts";

/**
 * The token a command connects with, read from real files in a root folder this test makes. Only a missing
 * file is "no token"; everything else that stops a token being read says what the system said and where.
 */

/** A host token is 32 bytes, written as 64 hex digits. */
const TOKEN_BYTES = 32;
const TOKEN = "ab".repeat(TOKEN_BYTES);
/** What the CLI exits with when the daemon refuses, or cannot be asked. */
const REFUSED_EXIT = 4;
const NO_ENV: Environment = {};
/** No file can be made unreadable to root, so the permission test cannot run as root. */
const isRoot = process.getuid?.() === 0;

// Integration tests run side by side, so a root folder is removed once every test is done with its own.
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

/** A folder of the test's own, made fresh so its tests can run side by side. */
async function newRoot(): Promise<string> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-token-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  roots.push(root);
  return root;
}

test("a seat wait includes the daemon hello in its deadline", async () => {
  const root = await newRoot();
  await Bun.write(`${root}/host.token`, TOKEN);
  const daemon = startWaitDaemon(`${root}/seatd.sock`);
  const helloDelayMs = 180;
  const out: string[] = [];
  try {
    daemon.setReplyDelay("hello", helloDelayMs);
    daemon.setState("idle");
    const code = await runSeatd({
      argv: ["--root", root, "--json", "wait", "worker", "--until", "idle", "--timeout", "25ms"],
      environment: {
        cwd: root,
        env: {},
        isStdinTty: false,
        readStdin: () => Promise.resolve(""),
        output: { out: (line: string): number => out.push(line), err: (): void => undefined },
      },
    });
    expect(code).toBe(EXIT_CODE.deliveryFailed);
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({ error: "WAIT_TIMEOUT" });
    expect(daemon.statusReads()).toBe(0);
  } finally {
    daemon.stop();
  }
});

/** The failure a connection to a root gives, which is the token's, because nothing listens there. */
async function connectionFailureAt(root: string): Promise<CliFailure> {
  const connected = await connectToDaemon({ env: NO_ENV, rootFlag: root });
  if (connected.ok) {
    connected.value.close();
    throw new Error("expected the connection to fail");
  }
  return connected.error;
}

/** The hint a connection to `root` gives from `env`, where nothing listens. */
async function connectionHintWith(env: Environment, root: string): Promise<string | undefined> {
  const connected = await connectToDaemon({ env, rootFlag: root });
  if (connected.ok) {
    connected.value.close();
    throw new Error("expected the connection to fail");
  }
  return connected.error.hint;
}

describe("a host token that is not there", () => {
  test("is no token, and the failure asks whether the daemon is running and says how to start it", async () => {
    const root = await newRoot();

    expect(await findToken({ kind: "hostFile", path: `${root}/host.token` })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await connectionFailureAt(root)).toEqual({
      exitCode: 4,
      error: "NO_TOKEN",
      reason: `no host token at ${root}/host.token; is the daemon running?`,
      hint: startDaemonHint(hostPlatform()),
    });
  });

  testsOn("darwin", () => {
    test("on a Mac with no launch agents installed, says to install them rather than naming them", async () => {
      const root = await newRoot();
      const env: Environment = Object.fromEntries([["HOME", root]]);

      expect(await connectionHintWith(env, root)).toBe(
        "the seatd service is not installed here (missing: seatd-holder, seatd); install it as " +
          "docs/deployment.md says, holder first; or run 'seatd doctor' to see what is missing",
      );
      await Bun.write(`${root}/Library/LaunchAgents/ai.torad.seatd-holder.plist`, "");
      await Bun.write(`${root}/Library/LaunchAgents/ai.torad.seatd.plist`, "");
      expect(await connectionHintWith(env, root)).toContain(
        "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-holder.plist",
      );
    });

    test("on a Mac with no HOME to look in, names no launch agent", async () => {
      const hint = await connectionHintWith(NO_ENV, await newRoot());

      expect(hint).toBe(
        "start seatd-holder, then seatd-daemon, or run 'seatd doctor' to see what is missing",
      );
      expect(hint).not.toContain("LaunchAgents");
    });
  });

  test("is no token when the whole root folder is not there either", async () => {
    const root = await newRoot();

    expect(await connectionFailureAt(`${root}/never-made`)).toMatchObject({
      exitCode: 4,
      error: "NO_TOKEN",
    });
  });
});

describe("a host token that is there", () => {
  test("is read and trimmed, and the environment's token needs no file", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token`, `${TOKEN}\n`);

    expect(await findToken({ kind: "hostFile", path: `${root}/host.token` })).toEqual({
      ok: true,
      value: TOKEN,
    });
    expect(await findToken({ kind: "env", variable: "TORAD_SEAT_TOKEN", token: "seat:b" })).toEqual({
      ok: true,
      value: "seat:b",
    });
  });
});

describe("a host token that cannot be read", () => {
  test("a folder where the file should be fails with the path and the cause, not 'is the daemon running?'", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token/inside`, "x");

    const failure = await connectionFailureAt(root);

    expect(failure.exitCode).toBe(REFUSED_EXIT);
    expect(failure.error).toBe("TOKEN_UNREADABLE");
    expect(failure.reason).toContain(`the host token at ${root}/host.token cannot be read: `);
    expect(failure.reason).toContain("EISDIR");
    expect(failure.reason).not.toContain("is the daemon running");
  });

  test("a root that is itself a file fails with the system's cause", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/not-a-folder`, "x");

    const failure = await connectionFailureAt(`${root}/not-a-folder`);

    expect(failure.exitCode).toBe(REFUSED_EXIT);
    expect(failure.error).toBe("TOKEN_UNREADABLE");
    expect(failure.reason).toContain(`${root}/not-a-folder/host.token`);
    expect(failure.reason).toContain("ENOTDIR");
  });

  test("an empty file fails as empty, not as missing", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token`, " \n");

    const failure = await connectionFailureAt(root);

    expect(failure).toEqual({
      exitCode: 4,
      error: "TOKEN_UNREADABLE",
      reason: `the host token at ${root}/host.token cannot be read: the file is empty`,
    });
  });
});

describe.skipIf(isRoot)("a host token file the caller may not read", () => {
  test("fails with the permission error", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token`, `${TOKEN}\n`);
    await Bun.spawn(["chmod", "000", `${root}/host.token`]).exited;

    const failure = await connectionFailureAt(root);

    expect(failure.error).toBe("TOKEN_UNREADABLE");
    expect(failure.reason).toContain("EACCES");
    expect(failure.reason).toContain(`${root}/host.token`);
    expect(failure.reason).not.toContain(TOKEN);
  });
});

describe("the root a command connects to", () => {
  test("--root wins over the environment, which is read by the daemon's own rule without it", async () => {
    const root = await newRoot();
    const env: Environment = Object.fromEntries([
      ["SEATD_ROOT", "/from-env"],
      ["HOME", root],
    ]);
    expect(await placeRoot({ rootFlag: "/flag", env })).toEqual({ ok: true, value: "/flag" });
    expect(await placeRoot({ rootFlag: undefined, env })).toEqual({ ok: true, value: "/from-env" });
    expect(await placeRoot({ rootFlag: undefined, env: Object.fromEntries([["HOME", root]]) })).toEqual({
      ok: true,
      value: `${root}/.local/state/seatd`,
    });
    await Bun.write(`${root}/.torad/host.token`, `${TOKEN}\n`);
    expect(await placeRoot({ rootFlag: undefined, env: Object.fromEntries([["HOME", root]]) })).toEqual({
      ok: true,
      value: `${root}/.torad`,
    });
  });

  test("--root settles the root even when the root's two names disagree", async () => {
    const env: Environment = Object.fromEntries([
      ["SEATD_ROOT", "/a"],
      ["TORAD_FLEET_ROOT", "/b"],
    ]);
    expect(await placeRoot({ rootFlag: "/flag", env })).toEqual({ ok: true, value: "/flag" });
  });
});

describe("a root or a token that cannot be settled", () => {
  test("two roots, no HOME, or two seat tokens fail before any connection, naming what to fix", async () => {
    const twoRoots = await connectToDaemon({
      env: Object.fromEntries([
        ["SEATD_ROOT", "/a"],
        ["TORAD_FLEET_ROOT", "/b"],
      ]),
      rootFlag: undefined,
    });
    expect(twoRoots).toEqual({
      ok: false,
      error: {
        exitCode: 4,
        error: "NAME_CONFLICT",
        reason:
          "SEATD_ROOT and TORAD_FLEET_ROOT name one setting and hold different values: unset one, or set both alike",
      },
    });
    expect(await connectToDaemon({ env: NO_ENV, rootFlag: undefined })).toEqual({
      ok: false,
      error: {
        exitCode: 4,
        error: "NO_ROOT",
        reason: "the daemon root cannot be placed: --root, SEATD_ROOT and HOME are all unset",
      },
    });
    const root = await newRoot();
    const twoTokens = await connectToDaemon({
      env: Object.fromEntries([
        ["SEATD_SEAT_TOKEN", "seat:a"],
        ["TORAD_SEAT_TOKEN", "seat:b"],
      ]),
      rootFlag: root,
    });
    expect(twoTokens).toMatchObject({ ok: false, error: { exitCode: 4, error: "NAME_CONFLICT" } });
    expect(JSON.stringify(twoTokens)).not.toContain("seat:");
  });
});

describe("the installed client's configured root", () => {
  test("client.json points a rootless terminal at its installed daemon ahead of legacy token files", async () => {
    const home = await newRoot();
    await Bun.write(`${home}/.torad/host.token`, TOKEN);
    await Bun.write(
      `${home}/.config/seatd/client.json`,
      JSON.stringify({ root: "/installed/seatd", future: true }),
    );
    const env = Object.fromEntries([["HOME", home]]);
    expect(await placeRoot({ rootFlag: undefined, env })).toEqual({ ok: true, value: "/installed/seatd" });
    expect(await placeRoot({ rootFlag: "/flag", env })).toEqual({ ok: true, value: "/flag" });
    expect(
      await placeRoot({
        rootFlag: undefined,
        env: Object.fromEntries([...Object.entries(env), ["SEATD_ROOT", "/env"]]),
      }),
    ).toEqual({ ok: true, value: "/env" });
  });
  test("an invalid config fails visibly rather than connecting to an unintended root", async () => {
    const home = await newRoot();
    await Bun.write(`${home}/.config/seatd/client.json`, '{"root":"relative"}');
    const answer = await placeRoot({ rootFlag: undefined, env: Object.fromEntries([["HOME", home]]) });
    expect(answer.ok).toBe(false);
  });
});
