import { afterAll, describe, expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import type { Output } from "../cli/cli-environment.types.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { doctorCommand } from "./diagnostics.handler.ts";

/*
 * doctor against a stand-in daemon on a real socket: the holder and systemd checks only warn while the daemon
 * answers, so a setup doctor passed before still passes, and a socket file nothing listens on is never "ok".
 */

const DOCTOR_FAILED_EXIT = 4;
/** Every capability the CLI requires, so the capabilities check passes. */
const CAPABILITIES = [
  "attach-event-diverged",
  "attach-stream",
  "viewport-attach",
  "write-enc",
  "seat-lifecycle",
  "seat-messaging",
  "seat-status",
];
/** A token of the length the daemon writes: 32 bytes as hex. */
const TOKEN_LENGTH = 64;
const TOKEN = "t".repeat(TOKEN_LENGTH);
const ROOT_TAG_LENGTH = 8;
/** How long doctor may take when the user manager never answers: its own limit, well short of upgrade's two minutes. */
const LOOKUP_BOUND_MS = 10_000;
const HANGING_TEST_MS = 30_000;
/** What a daemon that is not seatd answers a token with: authenticated, with no protocolVersion. */
const OTHER_HELLO = { ok: true, result: { authenticated: true, capabilities: [] } };
/** The two launch agents a Mac's install puts in ~/Library/LaunchAgents (docs/deployment.md). */
const LAUNCH_AGENTS = ["ai.torad.seatd-holder.plist", "ai.torad.seatd.plist"];
/** A program that listens on the path it is given and says so, until it is killed. */
const LISTENER = `Bun.listen({ unix: process.argv[1], socket: { data() {} } }); console.log("listening");`;

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

async function newRoot(): Promise<string> {
  const root = `/tmp/sd-doc-${crypto.randomUUID().slice(0, ROOT_TAG_LENGTH)}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  roots.push(root);
  return root;
}

interface WireCheck {
  readonly name: string;
  readonly status: string;
  readonly detail: string;
  readonly remediation: string | null;
}

async function doctorJson(
  root: string,
  env: Readonly<Record<string, string>>,
): Promise<{ readonly exitCode: number; readonly checks: readonly WireCheck[] }> {
  const out: string[] = [];
  const output: Output = {
    out: (line: string): void => {
      out.push(line);
    },
    err: (): void => undefined,
  };
  const exitCode = await doctorCommand({
    env,
    rootFlag: root,
    report: { command: "doctor", isJson: true, output, looks: PLAIN_LOOKS },
  });
  return { exitCode, checks: JSON.parse(out.join("\n")).result.checks };
}

function named(checks: readonly WireCheck[], name: string): WireCheck | undefined {
  return checks.find((check) => check.name === name);
}

/**
 * A socket file at `path` that nothing listens on: a listener killed outright, so it cannot remove its file, as a
 * holder that crashed leaves it.
 */
async function deadSocketAt(path: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", LISTENER, path], { stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  await reader.read();
  child.kill("SIGKILL");
  await child.exited;
  if (!(await Bun.file(path).stat()).isSocket()) {
    throw new Error(`the killed listener left no socket at ${path}`);
  }
}

describe("doctor with a daemon that answers and no holder", () => {
  test("passes with the holder as a warning, as a daemon without one passed before", async () => {
    const root = await newRoot();
    const daemon = startDaemon({ ok: true, result: [] }, { root, capabilities: CAPABILITIES });
    try {
      const run = await doctorJson(root, Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]));

      expect(run.exitCode).toBe(0);
      expect(named(run.checks, "hello")?.status).toBe("ok");
      expect(named(run.checks, "holder")).toMatchObject({ status: "warn", remediation: expect.any(String) });
    } finally {
      daemon.stop();
    }
  });

  test("a holder socket nothing listens on is not ok", async () => {
    const root = await newRoot();
    await deadSocketAt(`${root}/holder.sock`);
    const daemon = startDaemon({ ok: true, result: [] }, { root, capabilities: CAPABILITIES });
    try {
      const run = await doctorJson(root, Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]));

      expect(run.exitCode).toBe(0);
      expect(named(run.checks, "holder")?.status).toBe("warn");
    } finally {
      daemon.stop();
    }
  });
});

describe("doctor with no daemon", () => {
  test("a holder socket nothing listens on fails the holder check", async () => {
    const root = await newRoot();
    await deadSocketAt(`${root}/holder.sock`);

    const run = await doctorJson(root, {});

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    expect(named(run.checks, "holder")?.status).toBe("fail");
  });
});

testsOn("linux", () => {
  describe("the systemd check reads only this shell's way to the user's systemd", () => {
    test("a runtime folder with no manager warns and leaves a healthy daemon's doctor passing", async () => {
      const root = await newRoot();
      const daemon = startDaemon({ ok: true, result: [] }, { root, capabilities: CAPABILITIES });
      try {
        const env = Object.fromEntries([
          ["SEATD_SEAT_TOKEN", TOKEN],
          ["XDG_RUNTIME_DIR", "/nonexistent"],
        ]);
        const run = await doctorJson(root, env);

        expect(run.exitCode).toBe(0);
        expect(named(run.checks, "systemd")).toMatchObject({
          status: "warn",
          remediation: expect.stringContaining("loginctl enable-linger"),
        });
      } finally {
        daemon.stop();
      }
    });

    test("a manager socket or a bus socket nothing listens on is not ok", async () => {
      const root = await newRoot();
      await Bun.spawn(["mkdir", "-p", `${root}/run/systemd`]).exited;
      await deadSocketAt(`${root}/run/systemd/private`);
      await deadSocketAt(`${root}/bus`);

      const viaRuntime = await doctorJson(root, Object.fromEntries([["XDG_RUNTIME_DIR", `${root}/run`]]));
      const viaBus = await doctorJson(
        root,
        Object.fromEntries([["DBUS_SESSION_BUS_ADDRESS", `unix:path=${root}/bus`]]),
      );

      expect(named(viaRuntime.checks, "systemd")?.status).toBe("warn");
      expect(named(viaBus.checks, "systemd")?.status).toBe("warn");
    });
  });
});

describe("doctor with a daemon that is not seatd on the root's socket", () => {
  test("the hello says so, names the root and its socket, and points at the install steps", async () => {
    const root = await newRoot();
    const other = startDaemon({ ok: true, result: [] }, { root, hello: OTHER_HELLO });
    try {
      const run = await doctorJson(root, Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]));

      expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
      expect(named(run.checks, "socket")?.status).toBe("ok");
      const hello = named(run.checks, "hello");
      expect(hello?.status).toBe("fail");
      expect(hello?.detail).toContain("a daemon that is not seatd");
      expect(hello?.detail).toContain(`${root}/seatd.sock in ${root}`);
      expect(hello?.detail).toContain("reply has no protocolVersion");
      expect(hello?.remediation).toContain("docs/deployment.md");
      expect(named(run.checks, "capabilities")?.status).toBe("skipped");
    } finally {
      other.stop();
    }
  });
});

describe("doctor with a seatd daemon of another protocol version", () => {
  test("the hello keeps the version and says to install both from one release, never that it is not seatd", async () => {
    const root = await newRoot();
    const hello = { ok: true, result: { authenticated: true, protocolVersion: 2, capabilities: [] } };
    const daemon = startDaemon({ ok: true, result: [] }, { root, hello });
    try {
      const run = await doctorJson(root, Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]));

      const check = named(run.checks, "hello");
      expect(check?.detail).toStartWith("PROTOCOL: unsupported protocol version: 2");
      expect(check?.remediation).toContain("from the same release");
      expect(JSON.stringify(check)).not.toContain("not seatd");
    } finally {
      daemon.stop();
    }
  });
});

testsOn("darwin", () => {
  describe("doctor on a Mac names a launch agent only when it is installed", () => {
    test("with no launch agents, the socket and the holder say the service is not installed", async () => {
      const root = await newRoot();
      const home = await newRoot();

      const run = await doctorJson(root, Object.fromEntries([["HOME", home]]));

      for (const name of ["socket", "holder"]) {
        const remediation = named(run.checks, name)?.remediation;
        expect(remediation).toContain("not installed here");
        expect(remediation).not.toContain("launchctl");
      }
    });

    test("with both installed, the socket's step bootstraps them, holder first", async () => {
      const root = await newRoot();
      const home = await newRoot();
      await Promise.all(LAUNCH_AGENTS.map((name) => Bun.write(`${home}/Library/LaunchAgents/${name}`, "")));

      const run = await doctorJson(root, Object.fromEntries([["HOME", home]]));

      expect(named(run.checks, "socket")?.remediation).toContain(
        "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad.seatd-holder.plist && ",
      );
    });
  });
});

testsOn("linux", () => {
  describe("doctor on Linux names a user unit only when the user manager knows it", () => {
    /** A folder holding a stand-in systemctl that runs `body`: answering every LoadState, or never answering. */
    async function systemctlRunning(body: string): Promise<string> {
      const bin = await newRoot();
      await Bun.write(`${bin}/systemctl`, `#!/bin/sh\n${body}\n`);
      await Bun.spawn(["chmod", "755", `${bin}/systemctl`]).exited;
      return bin;
    }

    test("with neither unit, the socket and the holder say the service is not installed", async () => {
      const root = await newRoot();
      const bin = await systemctlRunning("echo not-found");

      const run = await doctorJson(root, Object.fromEntries([["PATH", bin]]));

      for (const name of ["socket", "holder"]) {
        const remediation = named(run.checks, name)?.remediation;
        expect(remediation).toContain("not installed here");
        expect(remediation).not.toContain("systemctl");
      }
    });

    test("with both loaded, the socket's step enables them, holder first", async () => {
      const root = await newRoot();
      const bin = await systemctlRunning("echo loaded");

      const run = await doctorJson(root, Object.fromEntries([["PATH", bin]]));

      expect(named(run.checks, "socket")?.remediation).toContain(
        "systemctl --user enable --now seatd-holder seatd",
      );
    });

    test(
      "a user manager that never answers leaves doctor unable to tell within seconds, with the commands as before",
      async () => {
        const root = await newRoot();
        const bin = await systemctlRunning("exec /bin/sleep 600");

        const started = Date.now();
        const run = await doctorJson(root, Object.fromEntries([["PATH", bin]]));

        expect(Date.now() - started).toBeLessThan(LOOKUP_BOUND_MS);
        expect(named(run.checks, "socket")?.remediation).toContain(
          "systemctl --user enable --now seatd-holder seatd",
        );
      },
      HANGING_TEST_MS,
    );
  });
});
