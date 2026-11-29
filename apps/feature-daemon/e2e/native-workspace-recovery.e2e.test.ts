import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { until } from "../../cli/src/session/_fake-terminal.ts";
import { HELD_INPUT_WAIT_MS } from "../../cli/src/workspace/workspace-held-input.policy.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import { until as untilPublic } from "./_holder-activity-rig.ts";
import { CSI, canonicalGrid, PREFIX, recordedPair, viewer, workspaceFor } from "./_native-workspace.ts";
import { canonicalPtyGrid, nativePtyPair, nativeReceipt, resizeAndRestore } from "./_native-workspace-pty.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TIMEOUT_MS = 20_000;
const LARGE = { cols: 160, rows: 27 };
const SMALL = { cols: 80, rows: 27 };

test(
  "real native PTYs retain focus and resized geometry across daemon restart and main-only crash",
  async () => {
    const pair = await nativePtyPair(cleanups);
    const { rig, control, watch, capture } = pair;
    await untilPublic(
      async () => [control, watch].every((view) => view.screen.frame().includes("READY")) || undefined,
      "native PTY paint",
    );
    control.child.terminal?.write(`NATIVE_LEFT_ONLY\n${PREFIX}oNATIVE_RIGHT_ONLY\n`);
    await untilPublic(
      async () => (await capture("right")).includes("GOT:NATIVE_RIGHT_ONLY") || undefined,
      "right focus input",
    );
    expect(await capture("left")).toContain("GOT:NATIVE_LEFT_ONLY");
    expect(await capture("left")).not.toContain("NATIVE_RIGHT_ONLY");
    expect(await capture("right")).not.toContain("NATIVE_LEFT_ONLY");
    watch.child.terminal?.write(`WATCH_FORBIDDEN\n${PREFIX}o`);
    const restored = await resizeAndRestore(pair);
    await rig.restart();
    await nativeReceipt(pair, "BEFORE_CRASH");
    process.kill(rig.daemonPid, "SIGKILL");
    await untilPublic(
      async () => !(await Bun.file(`/proc/${rig.daemonPid}/stat`).exists()) || undefined,
      "crashed source daemon exit",
    );
    await rig.restart();
    expect(unwrap(await rig.host.workspaceGet(restored.id)).workspace).toEqual(restored);
    await nativeReceipt(pair, "FRESH_PAINT");
    expect(await canonicalPtyGrid(pair)).toEqual({ cols: 22, rows: 15 });
    // Control has reflowed the program to its current rectangle; Watch keeps its independent crop.
    await nativeReceipt(pair, "BOTTOM_PAINT");
    const bottomResponseRow = 15;
    expect(control.screen.frame().split("\n")[bottomResponseRow]).toContain("GOT:BOTTOM_PAINT");
    expect(control.screen.frame()).toContain("> right");
    const rightPaneColumn = 23;
    expect(control.screen.cells()[1]?.[rightPaneColumn]?.text).toBe(">");
    const marker = "AFTER_CRASH";
    control.child.terminal?.write(`${marker}\n`);
    await untilPublic(
      async () => (await capture("right")).includes(`GOT:${marker}`) || undefined,
      "native reconnect input",
    );
    expect(await capture("left")).not.toContain(marker);
    for (const seat of ["left", "right"]) {
      expect(await capture(seat)).not.toContain("WATCH_FORBIDDEN");
      expect(unwrap(await rig.host.status(seat)).process?.pid).toBe(pair.pids.get(seat));
    }
    for (const view of [control, watch]) {
      view.child.terminal?.write(`${PREFIX}d`);
      expect(await view.child.exited).toBe(0);
    }
  },
  TIMEOUT_MS,
);

test(
  "public native Control reattaches a resized pane at its current rectangle after explicit restart",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    unwrap(await daemon.host.declare({ seat: "left", provider: "/bin/bash", workDir: daemon.home.rootDir }));
    const { workspace } = unwrap(
      await daemon.host.workspaceCreate({ name: "current-rectangle", seat: "left", windowName: "main" }),
    );
    const { tty, screen, ended } = await viewer({
      daemon,
      workspace,
      cleanups,
      shouldUseCli: true,
      ...LARGE,
    });
    await until(() => screen.frame().includes("ready"), "initial large Control paint");
    expect(await canonicalGrid(daemon, "left")).toEqual({ cols: 160, rows: 24 });
    screen.resize(SMALL.cols, SMALL.rows);
    tty.resize(SMALL);
    await until(
      () => screen.frame().trimEnd().split("\n").at(-1)?.includes("Prefix d") === true,
      "smaller local crop receipt",
    );
    const resizes = recording.resizesOf("left").length;
    await drive(daemon.root, daemon.host.restart("left"));
    await until(
      () => screen.frame().includes("waiting for restart") || screen.frame().includes("reconnecting"),
      "old observation ends",
    );
    unwrap(await daemon.host.write({ seat: "left", bytes: "seed" }));
    await until(
      () =>
        screen.frame().includes("ready") &&
        !screen.frame().includes("waiting for restart") &&
        !screen.frame().includes("reconnecting"),
      "current rectangle reattachment",
    );
    expect(await canonicalGrid(daemon, "left")).toEqual({ cols: 80, rows: 24 });
    expect(recording.resizesOf("left")).toHaveLength(resizes);
    tty.type("fresh-after-restart");
    await until(
      () => recording.typedInto("left").join("").includes("fresh-after-restart"),
      "reconnected input receipt",
    );
    tty.type(`${PREFIX}d`);
    await ended;
  },
  TIMEOUT_MS,
);

test(
  "a public Control accepts complete paste and mouse units after an actual bare Escape timeout",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups, false);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups, shouldUseCli: true });
    await until(() => screen.frame().includes("ready"), "Control receipt");
    const left = recording.typedInto("left").join("");
    tty.type("\u001b");
    await until(() => recording.typedInto("left").join("") === `${left}\u001b`, "bare Escape timer");
    const payload = `literal${PREFIX}o${PREFIX}d`;
    tty.type(`${CSI}200~${payload}${CSI}201~fresh`);
    await until(
      () => recording.typedInto("left").join("").endsWith(`${payload}fresh`),
      "literal paste after timeout",
    );
    expect(recording.typedInto("left").join("")).toBe(`${left}\u001b${payload}fresh`);
    expect(recording.typedInto("right").join("")).toBe("seed");
    expect(tty.isRaw).toBe(true);
    tty.type("\u001b");
    await until(() => recording.typedInto("left").join("").endsWith("\u001b"), "second bare Escape timer");
    tty.type(`${CSI}<0;45;3M`);
    await until(
      () => recording.typedInto("right").join("").includes(`${CSI}<0;`),
      "independent mouse coordinates and target",
    );
    expect(recording.typedInto("right").join("")).toBe(`seed${CSI}<0;4;1M`);
    tty.type(`${PREFIX}d`);
    await ended;
  },
  TIMEOUT_MS,
);

test(
  "a known public paste with bracketed mode disabled holds its end marker's first Escape through timeout",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups, false);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups, shouldUseCli: true });
    await until(() => screen.frame().includes("ready"), "Control receipt");
    const before = recording.typedInto("left").join("");
    tty.type(`${CSI}200~payload\u001b`);
    await until(() => recording.typedInto("left").join("") === `${before}payload`, "paste payload");
    const deadline = Date.now() + HELD_INPUT_WAIT_MS * 2;
    await until(() => Date.now() >= deadline, "actual end-marker ambiguity timeout");
    expect(recording.typedInto("left").join("")).toBe(`${before}payload`);
    tty.type("[201~fresh");
    await until(() => recording.typedInto("left").join("").endsWith("fresh"), "independent post-paste input");
    expect(recording.typedInto("left").join("")).toBe(`${before}payloadfresh`);
    tty.type(`${PREFIX}d`);
    await ended;
  },
  TIMEOUT_MS,
);

test(
  "a canceled public prompt retains delayed arrows, SS3, Unicode and paste through pane removal",
  async () => {
    for (const sequence of [
      "\u001b[A",
      "\u001bOA",
      "\u001bé",
      "\u001b🌍",
      `${CSI}200~${PREFIX}d${CSI}201~`,
    ]) {
      const { daemon, recording } = await recordedPair(cleanups);
      const workspace = await workspaceFor(daemon);
      const root = workspace.windows[0]?.root;
      if (root?.kind !== "split") {
        throw new Error("missing split");
      }
      const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups, shouldUseCli: true });
      await until(() => screen.frame().includes("ready"), "Control receipt");
      tty.type(`${PREFIX}%`);
      await until(() => screen.frame().includes("Existing seat"), "split prompt");
      tty.type("\u001b");
      await until(() => !screen.frame().includes("Existing seat"), "prompt Escape timer");
      const bytes = new TextEncoder().encode(sequence);
      tty.type(bytes.subarray(1, 2));
      unwrap(
        await daemon.host.workspaceEdit({
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          edit: { kind: "closePane", paneId: root.first.id },
        }),
      );
      await until(
        () => screen.frame().includes("> right") && !screen.frame().includes("> left"),
        "replacement pane receipt",
      );
      const tail = new Uint8Array(bytes.length - 2 + "fresh".length);
      tail.set(bytes.subarray(2));
      tail.set(new TextEncoder().encode("fresh"), bytes.length - 2);
      tty.type(tail);
      await until(
        () => recording.typedInto("right").join("").endsWith("fresh"),
        "independent input in suffix read",
      );
      expect(recording.typedInto("right").join("")).toBe("seedfresh");
      expect(tty.isRaw).toBe(true);
      tty.type(`${PREFIX}d`);
      await ended;
    }
  },
  TIMEOUT_MS,
);
