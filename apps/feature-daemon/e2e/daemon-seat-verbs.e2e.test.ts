import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import {
  createRecording,
  drive,
  lastSpecOf,
  recordingLauncher,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";

/**
 * The seat verbs of the daemon over a real socket with sim seats (14-build-order.md, phase 6): spawn,
 * write, readScreen, list, alive, resize, subscribe, kill, attach, and the attach token.
 */

/** The sim backend's first pid, and a token's length in hex characters. */
const FIRST_PID = 900_000_000;
const TOKEN_HEX_LENGTH = 64;

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** Initial terminal state and replay can precede the application output a watcher is waiting for. */
async function outputUntil(client: Pick<SeatdClient, "events">, expected: string): Promise<string> {
  let output = "";
  for await (const event of client.events()) {
    if (event.kind === "exit") {
      break;
    }
    if (event.kind === "output") {
      output += event.chunk ?? "";
      if (output.includes(expected)) {
        break;
      }
    }
  }
  return output;
}

async function makeProgram(directory: string): Promise<string> {
  const program = `${directory}/claudex`;
  await Bun.write(program, "#!/bin/sh\n");
  await Bun.spawn(["chmod", "755", program]).exited;
  return program;
}

describe("seat verbs: the plain verbs", () => {
  test("profileless programs launch from caller PATH or the work directory with verbatim argv and retained env", async () => {
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, { scriptFor: scriptOf([]) }),
    });
    const program = await makeProgram(daemon.home.providerBinDir);
    const extraArgs = ["--new-flag", "first line\nsecond; line $(literal) & <json>"];
    const env = Object.fromEntries([
      ["PATH", daemon.home.providerBinDir],
      ["PYTHONPATH", "/work/python"],
      ["CLAUDE_CONFIG_DIR", `${daemon.home.dir}/.claude-head`],
      ["SEATD_ROOT", "/private"],
    ]);
    unwrap(await daemon.host.spawn({ seat: "path-command", provider: "claudex", extraArgs, env }));
    const spec = lastSpecOf(recording, "path-command");
    expect<string>(spec.executable).toBe(program);
    expect(spec.args).toEqual(extraArgs);
    expect(spec.env.PATH).toBe(env.PATH);
    expect(spec.env.PYTHONPATH).toBe(env.PYTHONPATH);
    expect(spec.env.SEATD_ROOT).toBeUndefined();

    unwrap(
      await daemon.host.declare({
        seat: "relative-command",
        provider: "./claudex",
        workDir: daemon.home.providerBinDir,
        extraArgs,
        env,
      }),
    );
    const started = unwrap(
      await daemon.host.start({ seat: "relative-command", env: Object.fromEntries([["LANG", "C"]]) }),
    );
    expect(started.isWakeSent).toBe(false);
    const relative = lastSpecOf(recording, "relative-command");
    expect<string>(relative.executable).toBe(`${daemon.home.providerBinDir}/./claudex`);
    expect(relative.args).toEqual(extraArgs);
    expect(relative.env.CLAUDE_CONFIG_DIR).toBe(env.CLAUDE_CONFIG_DIR);
    expect(relative.env.HOME).toBe(daemon.root.config.seatEnv.HOME);
    expect(relative.env.LANG).toBe("C");
    unwrap(
      await daemon.host.declare({
        seat: "relative-command",
        provider: "./claudex",
        workDir: daemon.home.providerBinDir,
        env: Object.fromEntries([["LANG", "en_US.UTF-8"]]),
        harnessSessionId: "obsolete-profile-session",
      }),
    );
    unwrap(await drive(daemon.root, daemon.host.restart("relative-command")));
    expect(lastSpecOf(recording, "relative-command").env.CLAUDE_CONFIG_DIR).toBe(env.CLAUDE_CONFIG_DIR);
    expect(lastSpecOf(recording, "relative-command").args).toEqual(extraArgs);
    expect(lastSpecOf(recording, "relative-command").env.LANG).toBe("en_US.UTF-8");
  });
});

describe("seat verbs: terminal operations", () => {
  test("the cursor reply advances no turn or screen hash; only caller writes advance the live terminal", async () => {
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, {
        scriptFor: scriptOf(["where am I?\u001b[6n", "\r\nsecond turn\r\n", "third turn\r\n"]),
      }),
    });
    const spawned = unwrap(await daemon.host.spawn({ seat: "alpha", provider: "claude" }));
    expect(spawned.seat).toBe("alpha");
    expect(spawned.pid).toBe(FIRST_PID);
    expect(spawned.token).toHaveLength(TOKEN_HEX_LENGTH);
    expect(spawned.extensionFields).toEqual([]);

    unwrap(await daemon.host.write({ seat: "alpha", bytes: "look\n" }));
    const first = unwrap(await daemon.host.readScreen("alpha"));
    expect("frame" in first && first.frame).toContain("where am I?");
    expect("frame" in first && first.frame).not.toContain("second turn");
    // The terminal answered the cursor query after the eleven characters on the first row.
    expect(recording.repliesTo("alpha")).toEqual(["\u001b[1;12R"]);

    const again = unwrap(await daemon.host.readScreen("alpha", first.hash));
    expect("isUnchanged" in again && again.isUnchanged).toBe(true);

    unwrap(await daemon.host.write({ seat: "alpha", bytes: "again\n" }));
    const second = unwrap(await daemon.host.readScreen("alpha"));
    expect("frame" in second && second.frame).toContain("second turn");
    expect("frame" in second && second.frame).not.toContain("third turn");
    expect(second.hash).not.toBe(first.hash);

    const listed = unwrap(await daemon.host.list());
    expect(listed.seats).toHaveLength(1);
    expect(listed.seats[0]?.seat).toBe("alpha");
    expect(listed.seats[0]?.hasExited).toBe(false);

    expect(unwrap(await daemon.host.alive("alpha")).isAlive).toBe(true);
    unwrap(await daemon.host.resize({ seat: "alpha", cols: 120, rows: 40 }));
    // The sim seat ignores a resize, so the PTY edge is where the new size is seen.
    expect(recording.resizesOf("alpha").at(-1)).toEqual({ cols: 120, rows: 40 });
    expect(recording.typedInto("alpha")).toEqual(["look\n", "again\n"]);
  });
});

describe("seat verbs: ending a seat", () => {
  test("a subscriber sees the old exit; stale kills and exit replay cannot disrupt its replacement's attach", async () => {
    const daemon = await cleanups.startDaemon();
    expect(daemon.host.hasCapability("kill-episode-label")).toBe(true);
    unwrap(await daemon.host.spawn({ seat: "mortal", provider: "/bin/bash", episodeLabel: "ep-41" }));
    expect(unwrap(await daemon.host.list()).seats.map((row) => row.episodeLabel)).toEqual(["ep-41"]);
    unwrap(await daemon.host.subscribe("mortal"));

    unwrap(await daemon.host.signal("mortal", "SIGTERM"));
    expect(unwrap(await daemon.host.alive("mortal")).isAlive).toBe(true);

    const killed = unwrap(await drive(daemon.root, daemon.host.kill("mortal")));
    expect(killed.isKilled).toBe(true);
    expect(unwrap(await daemon.host.alive("mortal")).isAlive).toBe(false);

    const seen: string[] = [];
    for await (const event of daemon.host.events()) {
      seen.push(event.kind);
      if (event.kind === "exit") {
        break;
      }
    }
    expect(seen).toContain("exit");
    expect(refusalOf(await daemon.host.readScreen("mortal")).error).toBe("UNKNOWN_SEAT");

    unwrap(await daemon.host.spawn({ seat: "mortal", provider: "claude", episodeLabel: "ep-42" }));

    expect(refusalOf(await daemon.host.kill("mortal", "")).error).toBe("MALFORMED");
    expect(unwrap(await daemon.host.kill("mortal", "ep-41")).isKilled).toBe(false);
    expect(unwrap(await daemon.host.alive("mortal")).isAlive).toBe(true);
    // Attach before ep-42's first output: the retained exit for ep-41 must not end this stream.
    const watcher = await daemon.connect(unwrap(await daemon.host.mintAttachToken("mortal")).token);
    expect(unwrap(await watcher.attach({ seat: "mortal" })).isAttached).toBe(true);
    unwrap(await daemon.host.write({ seat: "mortal", bytes: "go\n" }));
    const successor: string[] = [];
    for await (const event of watcher.events()) {
      successor.push(event.kind);
      if (event.kind === "output" || event.kind === "exit") {
        break;
      }
    }
    expect(successor.at(-1)).toBe("output");
    expect(unwrap(await daemon.host.alive("mortal")).isAlive).toBe(true);
    watcher.close();

    expect(unwrap(await drive(daemon.root, daemon.host.kill("mortal", "ep-42"))).isKilled).toBe(true);
    expect(unwrap(await daemon.host.alive("mortal")).isAlive).toBe(false);
  });
});

describe("seat verbs: attach", () => {
  test("attach streams the seat's output, raw and as a viewport", async () => {
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf(["streamed bytes\r\n", "more bytes\r\n"]),
    });
    unwrap(await daemon.host.spawn({ seat: "watched", provider: "claude" }));

    // A token holds one active connection, so each watcher connects on its own minted token.
    const watcher = await daemon.connect(unwrap(await daemon.host.mintAttachToken("watched")).token);
    const ack = unwrap(await watcher.attach({ seat: "watched" }));
    expect(ack.isAttached).toBe(true);
    expect(ack.viewport).toBeUndefined();
    // The attach token cannot spawn another seat. Its own stream must keep working after the refusal.
    expect(refusalOf(await watcher.spawn({ seat: "extra", provider: "claude" })).error).toBe(
      "PRINCIPAL_DENIED",
    );

    unwrap(await daemon.host.write({ seat: "watched", bytes: "ping\n" }));
    const streamed = await outputUntil(watcher, "streamed bytes");
    expect(streamed).toContain("streamed bytes");

    const viewport = { cols: 20, rows: 5 };
    const cropped = await daemon.connect(unwrap(await daemon.host.mintAttachToken("watched")).token);
    const viewportAck = unwrap(await cropped.attach({ seat: "watched", viewport }));
    expect(viewportAck.viewport?.cols).toBe(viewport.cols);
    expect(viewportAck.viewport?.rows).toBe(viewport.rows);
    expect(await outputUntil(cropped, "streamed bytes")).toContain("streamed bytes");
    watcher.close();
    cropped.close();
  });
});
