import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { claudeProjectSlug } from "#adapters/transcripts/_claude-project-slug.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

async function turnRig(): Promise<{
  daemon: BootedDaemon;
  projects: string;
  path: string;
  recordPath: string;
  pid: number;
}> {
  const daemon = await cleanups.startDaemon({
    launcher: createBunTerminalAdapter,
    clockStartMs: Date.now(),
  });
  await Bun.write(`${daemon.home.providerBinDir}/claude`, "#!/bin/sh\nwhile :; do :; done\n");
  const session = "composer-turns";
  const workDir = daemon.home.dir;
  const slug = claudeProjectSlug(workDir);
  const projects = `${daemon.home.dir}/transcripts`;
  await Bun.write(
    `${daemon.home.rootDir}/harness-profiles.json`,
    JSON.stringify([
      { provider: "claude", transcripts: { projectsDir: projects, recordsDir: `${projects}/records` } },
    ]),
  );
  await daemon.root.signals.reload();
  const path = `${projects}/${slug}/${session}.jsonl`;
  unwrap(
    await daemon.host.declare({ seat: "turns", provider: "claude", workDir, harnessSessionId: session }),
  );
  const spawned = unwrap(
    await daemon.host.spawn({
      seat: "turns",
      provider: "claude",
      workDir,
      extraArgs: ["-c", "while :; do :; done"],
    }),
  );
  return { daemon, projects, path, recordPath: `${projects}/records/${spawned.pid}.json`, pid: spawned.pid };
}

async function reloadLifecycleFields(daemon: BootedDaemon, projects: string): Promise<void> {
  await Bun.write(
    `${daemon.home.rootDir}/harness-profiles.json`,
    JSON.stringify([
      {
        provider: "claude",
        transcripts: { projectsDir: projects, recordsDir: `${projects}/records` },
        status: {
          transcript: {
            timestamp: "when",
            rules: [
              { state: "working", match: { action: "begin" } },
              { state: "idle", match: { action: "finished" } },
            ],
          },
        },
      },
    ]),
  );
  await daemon.root.signals.reload();
}

test("a busy process follows turn boundaries before and after SIGHUP changes the lifecycle fields", async () => {
  const { daemon, projects, path, pid } = await turnRig();
  const entries: Record<string, unknown>[] = [];
  const append = async (entry: Record<string, unknown>): Promise<void> => {
    entries.push({ timestamp: new Date(daemon.root.clock.now()).toISOString(), ...entry });
    await Bun.write(path, `${entries.map((value) => JSON.stringify(value)).join("\n")}\n`);
  };
  await append({ type: "user", message: { role: "user", content: "hello" } });
  await append({
    type: "assistant",
    message: Object.fromEntries([
      ["role", "assistant"],
      ["content", "hello"],
      ["stop_reason", "end_turn"],
    ]),
  });
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({ state: "working" });
  await append({ type: "system", subtype: "turn_duration" });
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "idle",
    source: "profile",
  });
  await append({ type: "user", message: { role: "user", content: "again" } });
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "working",
    source: "profile",
  });
  await append({
    type: "assistant",
    message: Object.fromEntries([
      ["role", "assistant"],
      ["content", "tool"],
      ["stop_reason", "tool_use"],
    ]),
  });
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({ state: "working" });
  await append({ type: "system", subtype: "turn_duration" });
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({ state: "idle" });

  // Change the transcript vocabulary under the same CPU-bound process, not a fresh launch.
  await reloadLifecycleFields(daemon, projects);
  const when = new Date(daemon.root.clock.now()).toISOString();
  await Bun.write(path, `${JSON.stringify({ action: "begin", when })}\n`);
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "working",
    source: "profile",
  });
  await Bun.write(path, `${JSON.stringify({ action: "finished", when })}\n`);
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "idle",
    source: "profile",
  });
  expect(unwrap(await daemon.host.status("turns")).process.pid).toBe(pid);
});

test("live process state handles initial idle, interrupts, local commands and compaction despite CPU", async () => {
  const { daemon, path, recordPath, pid } = await turnRig();
  const timestamp = new Date(daemon.root.clock.now()).toISOString();
  const record = {
    pid,
    cwd: daemon.home.dir,
    sessionId: "composer-turns",
    startedAt: daemon.root.clock.now(),
    statusUpdatedAt: daemon.root.clock.now(),
    status: "idle",
  };
  await Bun.write(recordPath, JSON.stringify(record));
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "idle",
    source: "profile",
  });
  for (const content of [
    "[Request interrupted by user]",
    "<local-command-stdout>model changed</local-command-stdout>",
    "compact summary",
  ]) {
    await Bun.write(
      path,
      `${JSON.stringify({ type: "user", timestamp, message: { role: "user", content } })}\n`,
    );
    expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
      state: "idle",
      source: "profile",
    });
  }
  await Bun.write(recordPath, JSON.stringify({ ...record, status: "busy" }));
  expect(unwrap(await daemon.host.status("turns")).activity).toMatchObject({
    state: "working",
    source: "profile",
  });
  await Bun.write(recordPath, JSON.stringify({ ...record, pid: pid + 1 }));
  expect(unwrap(await daemon.host.status("turns")).activity).not.toMatchObject({ state: "idle" });
  await Bun.write(recordPath, JSON.stringify({ ...record, cwd: "/wrong-seat" }));
  expect(unwrap(await daemon.host.status("turns")).activity).not.toMatchObject({ state: "idle" });
});
