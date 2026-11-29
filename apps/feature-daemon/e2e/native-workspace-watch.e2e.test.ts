import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { RioScreen } from "@seatd/screen-engine";
import { runAttach } from "../../cli/src/commands/attach.handler.ts";
import { createFakeTerminal, until } from "../../cli/src/session/_fake-terminal.ts";
import { createCleanups } from "./_cleanups.ts";
import { createRecording, recordingLauncher, scriptOf, unwrap } from "./_harness.ts";
import {
  CSI,
  canonicalGrid,
  environment,
  PREFIX,
  recordedPair,
  screenText,
  viewer,
  workspaceFor,
} from "./_native-workspace.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TIMEOUT_MS = 20_000;
const INITIAL_WATCH_SIZE = { cols: 240, rows: 60 };
const LARGER_WATCH_SIZE = { cols: 320, rows: 90 };
const SMALL_WATCH_SIZE = { cols: 40, rows: 12 };

test(
  "public native Watch keeps canonical and PTY geometry unchanged through oversized attach, growth, zoom and focus",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const initial = await canonicalGrid(daemon, "left");
    expect(initial).toEqual({ cols: 80, rows: 24 });
    const options = { daemon, workspace, cleanups, isReadOnly: true, shouldUseCli: true };
    const watch = await viewer({ ...options, ...INITIAL_WATCH_SIZE });
    await until(
      () => watch.screen.frame().includes("Watch") && watch.screen.frame().includes("ready"),
      "oversized Watch paint",
    );
    expect(await canonicalGrid(daemon, "left")).toEqual(initial);
    expect(await canonicalGrid(daemon, "right")).toEqual(initial);
    expect(recording.resizesOf("left")).toEqual([]);
    expect(recording.resizesOf("right")).toEqual([]);

    const smaller = await viewer({ ...options, ...SMALL_WATCH_SIZE });
    await until(() => smaller.screen.frame().includes("ready"), "independent smaller Watch");
    watch.screen.resize(LARGER_WATCH_SIZE.cols, LARGER_WATCH_SIZE.rows);
    watch.tty.resize(LARGER_WATCH_SIZE);
    await until(
      () => watch.screen.frame().trimEnd().split("\n").at(-1)?.includes("Prefix d") === true,
      "grown local crop receipt",
    );
    watch.tty.type(`${PREFIX}z`);
    await until(
      () => watch.screen.frame().includes("focused view") && watch.screen.frame().includes("ready"),
      "zoomed oversized crop",
    );
    watch.tty.type(`${PREFIX}o`);
    await until(
      () => watch.screen.frame().includes("> right") && watch.screen.frame().includes("ready"),
      "zoomed focus navigation",
    );
    expect(smaller.screen.frame()).toContain("> left");
    expect(smaller.screen.frame()).not.toContain("focused view");
    watch.tty.type(`${PREFIX}z`);
    await until(() => !watch.screen.frame().includes("focused view"), "restored split crops");
    expect(await canonicalGrid(daemon, "left")).toEqual(initial);
    expect(await canonicalGrid(daemon, "right")).toEqual(initial);
    expect(recording.resizesOf("left")).toEqual([]);
    expect(recording.resizesOf("right")).toEqual([]);
    expect(unwrap(await daemon.host.alive("left")).isAlive).toBe(true);
    expect(unwrap(await daemon.host.alive("right")).isAlive).toBe(true);
    watch.tty.type(`${PREFIX}d`);
    smaller.tty.type(`${PREFIX}d`);
    await Promise.all([watch.ended, smaller.ended]);
  },
  TIMEOUT_MS,
);

test("plain read-only attach never resizes the program on attach or a later window change", async () => {
  const { daemon, recording } = await recordedPair(cleanups);
  const tty = createFakeTerminal({ size: SMALL_WATCH_SIZE });
  const ending = runAttach({
    seat: "left",
    attach: { isRawTransport: false, isSafeRender: false, isReadOnly: true },
    environment: environment(daemon),
    rootFlag: undefined,
    tty,
  });
  cleanups.add(async () => {
    tty.signal();
    await ending;
  });
  await until(() => tty.isListening && tty.written.join("").includes("ready"), "plain Watch paint");
  expect(await canonicalGrid(daemon, "left")).toEqual({ cols: 80, rows: 24 });
  tty.resize(LARGER_WATCH_SIZE);
  await until(() => tty.written.join("").includes(`${CSI}90;1H`), "larger plain Watch paint");
  expect(await canonicalGrid(daemon, "left")).toEqual({ cols: 80, rows: 24 });
  expect(recording.resizesOf("left")).toEqual([]);
  tty.type(`must-not-type${PREFIX}d`);
  expect(await ending).toBe(0);
  expect(recording.typedInto("left").join("")).not.toContain("must-not-type");
});

test("a raw attach survives an early resize refusal while the program is still spawning", async () => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const launcher = recordingLauncher(createRecording(), { scriptFor: scriptOf(["ready"]) });
  const daemon = await cleanups.startDaemon({
    launcher: () => {
      const backend = launcher();
      return {
        spawn: async (spec: Parameters<typeof backend.spawn>[0]) => {
          entered.resolve();
          await released.promise;
          return backend.spawn(spec);
        },
      };
    },
  });
  const spawning = daemon.host.spawn({ seat: "left", provider: "/bin/bash" });
  cleanups.add(async () => {
    released.resolve();
    await spawning;
  });
  await entered.promise;
  const tty = createFakeTerminal({ size: SMALL_WATCH_SIZE });
  const ending = runAttach({
    seat: "left",
    attach: { isRawTransport: true, isSafeRender: false },
    environment: environment(daemon),
    rootFlag: undefined,
    tty,
  });
  cleanups.add(async () => {
    tty.signal();
    await ending;
  });
  await until(() => tty.isListening, "attach accepted during spawn");
  released.resolve();
  unwrap(await spawning);
  unwrap(await daemon.host.write({ seat: "left", bytes: "tick" }));
  await until(() => tty.written.join("").includes("ready"), "live output after spawn");
  tty.type(`${PREFIX}d`);
  expect(await ending).toBe(0);
});

test("raw attach fits its first complete paint to the physical window before any bytes arrive", async () => {
  const large = { cols: 160, rows: 60 };
  const physical = { cols: 40, rows: 12 };
  const rowNumberWidth = 3;
  const text = Array.from(
    { length: large.rows },
    (_, row) =>
      `${CSI}${row + 1};1H${String(row).padStart(rowNumberWidth, "0")}${"x".repeat(large.cols - rowNumberWidth)}`,
  ).join("");
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(createRecording(), { scriptFor: scriptOf([text]) }),
  });
  unwrap(await daemon.host.spawn({ seat: "left", provider: "/bin/bash" }));
  unwrap(await daemon.host.resize({ seat: "left", ...large }));
  unwrap(await daemon.host.write({ seat: "left", bytes: "seed" }));
  using receiver = new RioScreen(physical);
  const tty = createFakeTerminal({
    size: physical,
    onOutput: (bytes: string): void => {
      receiver.feed(new TextEncoder().encode(bytes));
    },
  });
  const ending = runAttach({
    seat: "left",
    attach: { isRawTransport: true, isSafeRender: false },
    environment: environment(daemon),
    rootFlag: undefined,
    tty,
  });
  cleanups.add(async () => {
    tty.signal();
    await ending;
  });
  await until(() => tty.isListening && tty.written.join("").includes(`${CSI}12;1H`), "raw first paint");
  const expected = (await screenText(daemon, "left"))
    .split("\n")
    .map((row) => row.trimEnd())
    .join("\n");
  expect(receiver.frame()).toBe(expected);
  expect(await canonicalGrid(daemon, "left")).toEqual(physical);
  tty.type(`${PREFIX}d`);
  expect(await ending).toBe(0);
});

test(
  "public native input preserves prefix adjacency and admits detach after a timed-out bare Escape",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups, shouldUseCli: true });
    await until(() => screen.frame().includes("ready"), "Control paint");
    const sequence = `${PREFIX}${CSI}Ad`;
    tty.type(sequence);
    await until(
      () => recording.typedInto("left").join("").includes(sequence),
      "literal pending-prefix arrow and d",
    );
    expect(tty.isRaw).toBe(true);
    tty.type("\u001b");
    await until(
      () => recording.typedInto("left").join("").endsWith("\u001b"),
      "bare Escape timeout forwarding",
    );
    tty.type(`${PREFIX}oafter-focus`);
    await until(
      () => recording.typedInto("right").join("").includes("after-focus"),
      "independent focus chord",
    );
    tty.type("\u001b");
    await until(() => recording.typedInto("right").join("").endsWith("\u001b"), "second bare Escape timeout");
    tty.type(`${PREFIX}d`);
    await ended;
    expect(recording.typedInto("right").join("")).not.toContain(`${PREFIX}d`);
    expect(tty.isRaw).toBe(false);
  },
  TIMEOUT_MS,
);

test(
  "public native CLI honors a literal Escape prefix while pasted chords remain program input",
  async () => {
    const { daemon, recording } = await recordedPair(cleanups);
    const workspace = await workspaceFor(daemon);
    const { tty, screen, ended } = await viewer({
      daemon,
      workspace,
      cleanups,
      shouldUseCli: true,
      prefix: "\u001b",
    });
    await until(() => screen.frame().includes("ready"), "Control paint");
    tty.type("\u001bochosen");
    await until(
      () => recording.typedInto("right").join("").includes("chosen"),
      "configured Escape focus chord",
    );
    tty.type(`${CSI}200~\u001bd${CSI}201~`);
    await until(() => recording.typedInto("right").join("").includes("\u001bd"), "pasted Escape chord");
    expect(tty.isRaw).toBe(true);
    tty.type("\u001bd");
    await ended;
    expect(tty.isRaw).toBe(false);
  },
  TIMEOUT_MS,
);

test(
  "public native metadata removal discards fragmented SS3 and escaped Unicode suffixes instead of typing into another pane",
  async () => {
    for (const sequence of ["\u001bOA", "\u001bé", "\u001b🌍"]) {
      const { daemon, recording } = await recordedPair(cleanups);
      const workspace = await workspaceFor(daemon);
      const { tty, screen, ended } = await viewer({ daemon, workspace, cleanups, shouldUseCli: true });
      await until(() => screen.frame().includes("ready"), "Control paint");
      const root = workspace.windows[0]?.root;
      if (root?.kind !== "split") {
        throw new Error("missing split");
      }
      const bytes = new TextEncoder().encode(sequence);
      const before = recording.typedInto("right").join("");
      tty.type(bytes.subarray(0, 2));
      unwrap(
        await daemon.host.workspaceEdit({
          workspaceId: workspace.id,
          expectedRevision: workspace.revision,
          edit: { kind: "closePane", paneId: root.first.id },
        }),
      );
      await until(
        () => screen.frame().includes("> right") && !screen.frame().includes("> left"),
        "replacement pane metadata and receipt",
      );
      tty.type(bytes.subarray(2));
      tty.type("fresh");
      await until(() => recording.typedInto("right").join("").includes("fresh"), "fresh replacement input");
      expect(recording.typedInto("right").join("")).toBe(`${before}fresh`);
      tty.type(`${PREFIX}d`);
      await ended;
    }
  },
  TIMEOUT_MS,
);
