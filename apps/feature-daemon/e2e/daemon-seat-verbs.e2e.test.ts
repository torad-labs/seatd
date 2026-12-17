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
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/**
 * The seat verbs of the daemon over a real socket with sim seats (14-build-order.md, phase 6): spawn,
 * write, readScreen, list, alive, resize, submit, subscribe, kill, attach, and the attach token.
 */

/** The sim backend's first pid, and a token's length in hex characters. */
const FIRST_PID = 900_000;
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
    expect(relative.env.HOME).toBe(daemon.root.config.trustSettings.homeDir);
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
  test("spawn, write, readScreen, list, alive and resize", async () => {
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, {
        scriptFor: scriptOf(["first chunk\r\n", "second chunk\r\n"]),
      }),
    });
    const spawned = unwrap(await daemon.host.spawn({ seat: "alpha", provider: "claude" }));
    expect(spawned.seat).toBe("alpha");
    expect(spawned.pid).toBe(FIRST_PID);
    expect(spawned.token).toHaveLength(TOKEN_HEX_LENGTH);
    expect(spawned.extensionFields).toEqual([]);

    unwrap(await daemon.host.write({ seat: "alpha", bytes: "look\n" }));
    const first = unwrap(await daemon.host.readScreen("alpha"));
    expect("frame" in first && first.frame).toContain("first chunk");

    const again = unwrap(await daemon.host.readScreen("alpha", first.hash));
    expect("isUnchanged" in again && again.isUnchanged).toBe(true);

    unwrap(await daemon.host.write({ seat: "alpha", bytes: "again\n" }));
    const second = unwrap(await daemon.host.readScreen("alpha"));
    expect("frame" in second && second.frame).toContain("second chunk");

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

describe("seat verbs: what the screen answers", () => {
  test("the screen answers a seat's own cursor query without playing its next turn, so each caller write plays one", async () => {
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, {
        scriptFor: scriptOf(["where am I?\u001b[6n", "\r\nsecond turn\r\n", "third turn\r\n"]),
      }),
    });
    unwrap(await daemon.host.spawn({ seat: "asker", provider: "claude" }));

    unwrap(await daemon.host.write({ seat: "asker", bytes: "look\n" }));
    const first = unwrap(await daemon.host.readScreen("asker"));
    expect("frame" in first && first.frame).toContain("where am I?");
    expect("frame" in first && first.frame).not.toContain("second turn");
    // The query was answered: the cursor sits after the eleven characters on the first row.
    expect(recording.repliesTo("asker")).toEqual(["\u001b[1;12R"]);

    unwrap(await daemon.host.write({ seat: "asker", bytes: "again\n" }));
    const second = unwrap(await daemon.host.readScreen("asker"));
    expect("frame" in second && second.frame).toContain("second turn");
    expect("frame" in second && second.frame).not.toContain("third turn");
    expect(recording.typedInto("asker")).toEqual(["look\n", "again\n"]);
  });

  test("submit types, sees the echo, and presses enter", async () => {
    const text = "hello seat";
    const ruleWidth = 40;
    const rule = "─".repeat(ruleWidth);
    const box = (line: string): string => `${CLEAR_SCREEN}${rule}\r\n❯ ${line}\r\n${rule}\r\n`;
    const daemon = await cleanups.startDaemon({
      scriptFor: scriptOf([box(text), box("")], box("")),
    });
    unwrap(await daemon.host.spawn({ seat: "typist", provider: "claude" }));
    const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: "typist", text })));
    expect(receipt.isSubmitted).toBe(true);
    expect(receipt.attempts).toBe(1);
  });
});

describe("seat verbs: ending a seat", () => {
  test("subscribe sees the exit when the seat is killed", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "mortal", provider: "/bin/bash" }));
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
  });

  test("a kill naming a label ends only the generation spawned under it, as a gym recovering its seats needs", async () => {
    const daemon = await cleanups.startDaemon();
    expect(daemon.host.hasCapability("kill-episode-label")).toBe(true);
    unwrap(await daemon.host.spawn({ seat: "grader-7", provider: "claude", episodeLabel: "ep-41" }));
    expect(unwrap(await daemon.host.list()).seats.map((row) => row.episodeLabel)).toEqual(["ep-41"]);
    // The generation the gym listed ends, and its name is spawned again under another label.
    expect(unwrap(await drive(daemon.root, daemon.host.kill("grader-7"))).isKilled).toBe(true);
    unwrap(await daemon.host.spawn({ seat: "grader-7", provider: "claude", episodeLabel: "ep-42" }));

    expect(unwrap(await daemon.host.kill("grader-7", "ep-41")).isKilled).toBe(false);
    expect(unwrap(await daemon.host.alive("grader-7")).isAlive).toBe(true);
    expect(unwrap(await drive(daemon.root, daemon.host.kill("grader-7", "ep-42"))).isKilled).toBe(true);
    expect(unwrap(await daemon.host.alive("grader-7")).isAlive).toBe(false);
  });

  test("a kill whose label is empty is refused MALFORMED over the wire and leaves the seat alive", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "grader-7", provider: "claude", episodeLabel: "ep-41" }));
    expect(refusalOf(await daemon.host.kill("grader-7", "")).error).toBe("MALFORMED");
    expect(unwrap(await daemon.host.alive("grader-7")).isAlive).toBe(true);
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

  test("a raw attach to a respawned name before its first output streams the new episode, never the old exit", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "reused", provider: "claude" }));
    expect(unwrap(await drive(daemon.root, daemon.host.kill("reused"))).isKilled).toBe(true);
    expect(unwrap(await daemon.host.alive("reused")).isAlive).toBe(false);
    // The successor prints nothing until it is typed into, so the attach lands before its first output.
    unwrap(await daemon.host.spawn({ seat: "reused", provider: "claude" }));
    const watcher = await daemon.connect(unwrap(await daemon.host.mintAttachToken("reused")).token);
    expect(unwrap(await watcher.attach({ seat: "reused" })).isAttached).toBe(true);
    unwrap(await daemon.host.write({ seat: "reused", bytes: "go\n" }));
    const seen: string[] = [];
    for await (const event of watcher.events()) {
      seen.push(event.kind);
      if (event.kind === "output" || event.kind === "exit") {
        break;
      }
    }
    expect(seen.at(-1)).toBe("output");
    expect(unwrap(await daemon.host.alive("reused")).isAlive).toBe(true);
    watcher.close();
  });
});

describe("attach tokens", () => {
  test("a minted attach token attaches once, and may not spawn", async () => {
    const daemon = await cleanups.startDaemon();
    unwrap(await daemon.host.spawn({ seat: "stage", provider: "claude" }));
    const minted = unwrap(await daemon.host.mintAttachToken("stage"));
    const guest = await daemon.connect(minted.token);
    expect(unwrap(await guest.attach({ seat: "stage" })).isAttached).toBe(true);
    expect(refusalOf(await guest.spawn({ seat: "extra", provider: "claude" })).error).toBe(
      "PRINCIPAL_DENIED",
    );
    guest.close();
  });
});
