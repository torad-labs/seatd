import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createFakeTerminal, until, untilRetrying } from "../../cli/src/session/_fake-terminal.ts";
import { runWorkspaceCli } from "../../cli/src/workspace/workspace-cli.service.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, lastSpecOf, unwrap } from "./_harness.ts";
import {
  CSI,
  environment,
  PREFIX,
  realPair,
  recordedPair,
  screenText,
  viewer,
  workspaceFor,
} from "./_native-workspace.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const SETTLE_MS = 20;
const RESIZE_SETTLE_MS = 30;
const SLOW_TIMEOUT_MS = 20_000;
test(
  "native workspaces compose two real programs with independent focus and useful compact navigation",
  async () => {
    const daemon = await realPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups });
    await until(
      () => screen.frame().includes("LEFT界") && screen.frame().includes("RIGHT"),
      "both real terminals in split panes",
    );
    expect(screen.cells()[2]?.[0]?.style.fg).toBe(1);
    tty.type(`left-input\n${PREFIX}oright-input\n`);
    await until(() => screen.frame().includes("right-input"), "right pane input");
    expect(await screenText(daemon, "left")).toContain("left-input");
    expect(await screenText(daemon, "left")).not.toContain("right-input");
    expect(await screenText(daemon, "right")).not.toContain("left-input");
    tty.resize({ cols: 20, rows: 8 });
    await until(() => tty.written.join("").includes("focused view"), "compact focus view");
    tty.type(`${PREFIX}o`);
    await Bun.sleep(SETTLE_MS);
    expect(unwrap(await daemon.host.alive("left")).isAlive).toBe(true);
    tty.type(`${PREFIX}d`);
    await ended;
    expect(tty.isRaw).toBe(false);
    expect(unwrap(await daemon.host.alive("right")).isAlive).toBe(true);
  },
  SLOW_TIMEOUT_MS,
);
test(
  "each Watch keeps its own viewport while layouts and windows change without stopping programs",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const watch = await viewer({ daemon, workspace, cleanups, isReadOnly: true, cols: 40, rows: 12 });
    await until(() => watch.screen.frame().includes("Watch"), "independent Watch");
    const control = await viewer({ daemon, workspace, cleanups });
    await until(() => control.screen.frame().includes("ready"), "simultaneous Control");
    watch.tty.type(`${PREFIX}o`);
    control.tty.type("control-focus");
    await until(
      () => recording.typedInto("left").join("").includes("control-focus"),
      "independent viewer focus",
    );
    expect(recording.typedInto("right").join("")).not.toContain("control-focus");
    // Control fits each program to its rectangle; the smaller Watch never chooses the grid.
    expect(recording.resizesOf("left")).toEqual([{ cols: 40, rows: 21 }]);
    expect(recording.resizesOf("right")).toEqual([{ cols: 39, rows: 21 }]);
    watch.tty.type(`watch-must-not-type\n${PREFIX}%`);
    await until(() => watch.tty.written.join("").includes("Watch is read-only"), "Watch refusal");
    expect(await screenText(daemon, "left")).not.toContain("watch-must-not-type");
    const env = environment(daemon);
    expect(
      await runWorkspaceCli({ argv: ["workspace", "layout-save", "native", "daily"], environment: env }),
    ).toEqual({ isHandled: true, exitCode: 0 });
    expect(
      await runWorkspaceCli({
        argv: ["workspace", "window-new", "native", "logs", "right"],
        environment: env,
      }),
    ).toEqual({ isHandled: true, exitCode: 0 });
    await until(() => watch.tty.written.join("").includes("logs"), "new window metadata");
    watch.tty.type(`${PREFIX}n`);
    expect(
      await runWorkspaceCli({ argv: ["workspace", "layout-restore", "native", "daily"], environment: env }),
    ).toEqual({ isHandled: true, exitCode: 0 });
    watch.tty.type(`${PREFIX}d`);
    await watch.ended;
    expect(unwrap(await daemon.host.alive("right")).isAlive).toBe(true);
  },
  SLOW_TIMEOUT_MS,
);
test(
  "native output receipt gates mouse while partial paste and report retain their originating pane",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups });
    await until(() => tty.written.join("").includes("ready"), "complete initial paint");
    await Bun.sleep(SETTLE_MS);
    tty.type(`${CSI}200~first`);
    const root = workspace.windows[0]?.root;
    if (root?.kind !== "split") {
      throw new Error("missing split");
    }
    unwrap(
      await daemon.host.workspaceEdit({
        workspaceId: workspace.id,
        expectedRevision: workspace.revision,
        edit: { kind: "closePane", paneId: root.first.id },
      }),
    );
    // The daemon announces no layout change: the viewer adopts it on its layout clock's next read.
    await until(() => !screen.frame().includes("left |"), "the closed pane leaving the viewer");
    tty.type(`second${CSI}201~`);
    expect(recording.typedInto("right").join("")).not.toContain("second");
    tty.delayOutput();
    tty.resize({ cols: 60, rows: 20 });
    await Bun.sleep(RESIZE_SETTLE_MS);
    tty.type(`${CSI}<0;3;3M`);
    await Bun.sleep(SETTLE_MS);
    expect(recording.typedInto("right").join("")).not.toContain(`${CSI}<0;`);
    tty.completeOutput();
    // The pane drops a mouse report sent before its paint at the new size is received, and at a load near 150 that
    // paint came after any fixed wait (lane, 19:41 CT November 17, 2026): the split report is typed until one lands.
    await untilRetrying(() => recording.typedInto("right").join("").includes(`${CSI}<0;3;1M`), {
      attempt: () => {
        tty.type(`${CSI}<0;3;`);
        tty.type("3M");
      },
      label: "mouse after real output receipt",
    });
    tty.type(`${PREFIX}d`);
    await ended;
  },
  SLOW_TIMEOUT_MS,
);

test(
  "workspace command launches preserve literal multiline argv and their saved restart declaration",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const paneId = workspace.windows[0]?.root;
    if (paneId?.kind !== "split") {
      throw new Error("missing split");
    }
    const args = ["--new-flag", "line one\n$(literal); <json>\nline two"];
    const env = environment(daemon);
    const launch = (seat: string): ReturnType<typeof runWorkspaceCli> =>
      runWorkspaceCli({
        argv: [
          "workspace",
          "pane-launch",
          "native",
          paneId.first.id,
          seat,
          "--cwd",
          ".",
          "--",
          "/bin/cat",
          ...args,
        ],
        environment: env,
      });
    const refusedExit = 4;
    expect(await launch("left")).toEqual({ isHandled: true, exitCode: refusedExit });
    expect(unwrap(await daemon.host.workspaceGet(workspace.id)).workspace).toEqual(workspace);
    expect(await launch("launched")).toEqual({ isHandled: true, exitCode: 0 });
    expect(lastSpecOf(recording, "launched").args).toEqual(args);
    await drive(daemon.root, daemon.host.stop("launched"));
    unwrap(await daemon.host.start({ seat: "launched" }));
    expect(lastSpecOf(recording, "launched").args).toEqual(args);
    expect(unwrap(await daemon.host.status("launched")).declaration?.provider).toBe("/bin/cat");
  },
  SLOW_TIMEOUT_MS,
);
test(
  "the physical terminal brackets paste even when the focused program disables it",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups, false);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups });
    await until(() => screen.frame().includes("ready"), "initial program paint");
    tty.type(`${PREFIX}o`);
    await until(() => screen.frame().includes("> right"), "plain program focus");
    expect(screen.mode().isBracketedPaste).toBe(true);
    const payload = `${PREFIX}d${PREFIX}!literal é🌍`;
    let pasted = payload;
    if (screen.mode().isBracketedPaste) {
      pasted = `${CSI}200~${payload}${CSI}201~`;
    }
    tty.type(pasted);
    await until(() => recording.typedInto("right").join("").includes(payload), "literal pasted chords");
    expect(recording.typedInto("right").join("")).not.toContain(`${CSI}200~`);
    expect(tty.isRaw).toBe(true);
    tty.type(`${PREFIX}d`);
    await ended;
  },
  SLOW_TIMEOUT_MS,
);

test(
  "native launch prompts own chunked paste and preserve pasted and typed Unicode argv",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups });
    await until(() => screen.frame().includes("ready"), "initial program paint");
    tty.type(`${PREFIX}!\u001b`);
    await until(() => screen.frame().includes("Launch JSON"), "prompt before Escape timeout");
    await until(() => !screen.frame().includes("Launch JSON"), "bare Escape cancellation");
    tty.type("[200~late-paste-must-not-leak\r");
    tty.type(`${CSI}201~`);
    tty.type("after-cancel");
    await until(
      () => recording.typedInto("left").join("").includes("after-cancel"),
      "normal input after canceled paste",
    );
    expect(recording.typedInto("left").join("")).not.toContain("late-paste-must-not-leak");
    const before = recording.typedInto("left").join("");
    const argv = ["/bin/cat", "é界🌍", "line one\n$(literal)"];
    const workDir = `${daemon.home.rootDir}/café_日本_🌍`;
    const json = JSON.stringify({ seat: "pasted", argv, workDir }, undefined, 2);
    tty.type(`${PREFIX}!${CSI}20`);
    // Each read can end within a marker or a Unicode character. Pasted newlines never submit.
    for (const byte of new TextEncoder().encode(`0~${json}${CSI}201~`)) {
      tty.type(Uint8Array.of(byte));
    }
    await until(() => screen.frame().includes("Launch JSON"), "paste still belongs to the launch prompt");
    expect(recording.typedInto("left").join("")).toBe(before);
    tty.type("\r");
    await until(
      () => recording.specs.some((spec) => spec.env.TORAD_SEAT === "pasted"),
      "pasted literal command launch",
    );
    expect(lastSpecOf(recording, "pasted").args).toEqual(argv.slice(1));
    expect<string>(lastSpecOf(recording, "pasted").cwd).toBe(workDir);
    await until(() => screen.frame().includes("pasted |"), "first launch mutation");
    const typed = ["/bin/cat", "café_日本_🌍"];
    tty.type(`${PREFIX}!`);
    for (const byte of new TextEncoder().encode(JSON.stringify({ seat: "typed", argv: typed }))) {
      tty.type(Uint8Array.of(byte));
    }
    tty.type("\r");
    await until(
      () => recording.specs.some((spec) => spec.env.TORAD_SEAT === "typed"),
      "typed Unicode command launch",
    );
    expect(lastSpecOf(recording, "typed").args).toEqual(typed.slice(1));
    expect(recording.typedInto("left").join("")).toBe(before);
    tty.type(`${PREFIX}d`);
    await ended;
  },
  SLOW_TIMEOUT_MS,
);

test(
  "an invalid pane never opens a terminal and a deleted workspace detaches its viewer without killing programs",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const refusedTty = createFakeTerminal();
    const result = await runWorkspaceCli({
      argv: ["workspace", "attach", "native", "--pane", "missing"],
      environment: environment(daemon),
      tty: refusedTty,
    });
    const refusedExit = 4;
    expect(result).toEqual({ isHandled: true, exitCode: refusedExit });
    expect(refusedTty.isRaw).toBe(false);
    expect(refusedTty.written).toEqual([]);

    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups });
    await until(() => screen.frame().includes("ready"), "initial program paint");
    tty.type(`${CSI}200~before`);
    await until(() => recording.typedInto("left").join("").includes("before"), "input before deletion");
    unwrap(
      await daemon.host.workspaceDelete({ workspaceId: workspace.id, expectedRevision: workspace.revision }),
    );
    await until(() => !tty.isListening, "deleted workspace viewer termination");
    await ended;
    const received = recording.typedInto("left").join("");
    tty.type(`after${CSI}201~ordinary`);
    expect(recording.typedInto("left").join("")).toBe(received);
    expect(tty.notices).toContain("workspace does not exist");
    expect(tty.isRaw).toBe(false);
    expect(unwrap(await daemon.host.alive("left")).isAlive).toBe(true);
    expect(unwrap(await daemon.host.alive("right")).isAlive).toBe(true);
  },
  SLOW_TIMEOUT_MS,
);
