import { expect, test } from "bun:test";
import { CSI, fixture, RIGHT_COL, target } from "./_workspace-input.ts";
import { WorkspaceInput } from "./workspace-input.policy.ts";
import type { WorkspaceInputSnapshot, WorkspaceInputTarget } from "./workspace-input.types.ts";

const FAR_COL = 100;
const LONG_PASTE_COUNT = 5000;

test("focus changes route fresh keys immediately but cannot take over a split paste", () => {
  const run = fixture();
  const encoder = new TextEncoder();
  run.input.accept(encoder.encode(`left${String.fromCharCode(1)}oright`));
  expect(run.writes).toEqual([
    { pane: "left", text: "left" },
    { pane: "right", text: "right" },
  ]);
  run.input.accept(encoder.encode("\u001b[20"));
  run.input.flush();
  run.focus(target("left"));
  const body = `hello\u0001d${CSI}<0;25;2M`;
  run.input.accept(encoder.encode(`0~${body}`));
  run.input.accept(encoder.encode(`${CSI}201~after`));
  expect(Uint8Array.from(run.received.get("right") ?? [])).toEqual(
    encoder.encode(`right${CSI}200~${body}${CSI}201~`),
  );
  expect(run.writes.at(-1)).toEqual({ pane: "left", text: "after" });
  expect(run.actions).toEqual(["o"]);
});

test("a split click keeps its original pane and crop; separators and unpainted panes receive nothing", () => {
  const encoder = new TextEncoder();
  const writes: { pane: string | undefined; text: string }[] = [];
  let focused = target("left");
  let right = target("right", RIGHT_COL);
  const input = new WorkspaceInput({
    prefix: "\u0001",
    snapshot: () => ({ focused, panes: [focused, right] }),
    send: (pane: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      writes.push({ pane: pane?.paneId, text: new TextDecoder().decode(bytes) });
    },
    focus: () => undefined,
    action: () => "continue",
  });
  input.accept(encoder.encode("\u001b[<0;21;3M\u001b[<0;25;"));
  input.flush();
  expect(writes).toEqual([]);
  focused = target("left", FAR_COL);
  input.accept(encoder.encode("3M"));
  expect(writes).toEqual([{ pane: "right", text: "\u001b[<0;11;11M" }]);

  // The paint must already be acknowledged at the start of a click, not just at its end.
  right = { ...right, isReady: false };
  input.accept(encoder.encode("\u001b[<0;25;"));
  right = { ...right, isReady: true };
  input.accept(encoder.encode("3M"));
  expect(writes).toHaveLength(1);
});

test("an unknown prefix chord preserves UTF-8 and its original target across both focus changes", () => {
  const left = target("left");
  const right = target("right", RIGHT_COL);
  let focused = left;
  const received = new Map<WorkspaceInputTarget | undefined, number[]>();
  const input = new WorkspaceInput({
    prefix: "\u0001",
    snapshot: (): WorkspaceInputSnapshot => ({ focused, panes: [left, right] }),
    send: (pane: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      received.set(pane, [...(received.get(pane) ?? []), ...bytes]);
    },
    action: (): "continue" => "continue",
    focus: (): void => {
      // This test changes focus through its explicit snapshots.
    },
  });
  const chords = ["é", "界", "🌍", "\u001bé"];
  for (const chord of chords) {
    focused = left;
    input.accept(Uint8Array.of(1));
    focused = right;
    const bytes = new TextEncoder().encode(chord);
    input.accept(bytes.subarray(0, 1));
    // The pane is recreated with the same ID and reconnect epoch before continuation.
    focused = target("left");
    for (const byte of bytes.subarray(1)) {
      input.accept(Uint8Array.of(byte));
    }
  }
  const expected = chords.map((chord) => `\u0001${chord}`).join("");
  expect(Uint8Array.from(received.get(left) ?? [])).toEqual(new TextEncoder().encode(expected));
  expect(received.size).toBe(1);
  expect(received.has(right)).toBe(false);
  input.accept(new TextEncoder().encode("after"));
  expect(new TextDecoder().decode(Uint8Array.from(received.get(focused) ?? []))).toBe("after");
});

test("an intervening escape resolves a pending prefix in byte order without consuming a later action key", () => {
  for (const sequence of ["\u0001\u001bx", `\u0001${CSI}A`]) {
    for (const shouldFlush of [false, true]) {
      const run = fixture();
      run.input.accept(new TextEncoder().encode(sequence));
      if (shouldFlush) {
        run.input.flush();
      }
      run.input.accept(new TextEncoder().encode("d"));
      run.input.flush();
      expect(run.actions).toEqual([]);
      expect(run.writes.map((write) => write.text).join("")).toBe(`${sequence}d`);
    }
  }
});

test("the configured Escape prefix handles chords while complete paste and terminal keys stay literal", () => {
  const run = fixture("\u001b");
  run.input.accept(new TextEncoder().encode("\u001bo"));
  run.input.accept(new TextEncoder().encode(`${CSI}200~\u001bd${CSI}201~${CSI}A\u001bOA`));
  expect(run.actions).toEqual(["o"]);
  expect(run.writes.map((write) => write.text).join("")).toBe(`${CSI}200~\u001bd${CSI}201~${CSI}A\u001bOA`);
  run.input.accept(new TextEncoder().encode("\u001bO"));
  run.input.flush();
  expect(run.actions).toEqual(["o", "O"]);
  run.input.accept(new TextEncoder().encode("\u001bd"));
  expect(run.actions).toEqual(["o", "O", "d"]);

  // A chord acts on the pane it began in, whichever has the focus at its second key.
  const split = fixture("\u001b");
  split.input.accept(new TextEncoder().encode("\u001b"));
  split.focus(target("right", RIGHT_COL));
  split.input.accept(new TextEncoder().encode("H"));
  expect(split.actions).toEqual(["H"]);
  expect(split.owners).toEqual(["left"]);
});

test("SS3 keys and plain or Escape-prefixed UTF-8 keep their owner through every split and timeout", () => {
  for (const sequence of ["é", "界", "🌍", "\u001bOA", "\u001bOP", "\u001bé", "\u001b界", "\u001b🌍"]) {
    const bytes = new TextEncoder().encode(sequence);
    for (let split = 1; split < bytes.length; split += 1) {
      const run = fixture();
      run.input.accept(bytes.subarray(0, split));
      run.input.flush();
      run.focus(target("right", RIGHT_COL));
      run.input.accept(bytes.subarray(split));
      run.input.accept(new TextEncoder().encode("fresh"));
      const context = `${JSON.stringify(sequence)} at ${split}`;
      expect(
        run.writes.filter((write) => write.pane === "right"),
        context,
      ).toEqual([{ pane: "right", text: "fresh" }]);
      expect(Uint8Array.from(run.received.get("left") ?? []), context).toEqual(bytes);
      expect(run.actions, context).toEqual([]);
    }
  }
});

test("after a timed Escape only independent chords act, never chord bytes in a paste or mouse report", () => {
  const run = fixture();
  const encoder = new TextEncoder();
  const afterEscape = (next: string): void => {
    run.input.accept(encoder.encode("\u001b"));
    run.input.flush();
    run.input.accept(encoder.encode(next));
  };
  const paste = `${CSI}200~${"é🌍".repeat(LONG_PASTE_COUNT)}\u0001o\u0001d${CSI}201~`;
  afterEscape(paste);
  expect(run.actions).toEqual([]);
  expect(run.writes).toEqual([
    { pane: "left", text: "\u001b" },
    { pane: "left", text: paste },
  ]);
  afterEscape("\u0001o");
  expect(run.actions).toEqual(["o"]);
  expect(run.writes.at(-1)).toEqual({ pane: "left", text: "\u001b" });
  run.focus(target("left"));
  afterEscape(`${CSI}<0;25;3M`);
  expect(run.writes.at(-1)).toEqual({ pane: "right", text: `${CSI}<0;11;11M` });
  afterEscape("\u0001d");
  expect(run.actions).toEqual(["o", "d"]);
  expect(run.writes.at(-1)).toEqual({ pane: "right", text: "\u001b" });
});

test("an open paste holds every partial end delimiter across timeout, including its first Escape", () => {
  for (const isBracketedPaste of [false, true]) {
    for (let split = 1; split < `${CSI}201~`.length; split += 1) {
      const pane = { ...target("left"), isBracketedPaste };
      const received: number[] = [];
      const input = new WorkspaceInput({
        prefix: "\u0001",
        snapshot: () => ({ focused: pane, panes: [pane] }),
        send: (_: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
          received.push(...bytes);
        },
        action: () => "continue",
        focus: () => undefined,
      });
      const ending = `${CSI}201~`;
      input.accept(new TextEncoder().encode(`${CSI}200~payload${ending.slice(0, split)}`));
      input.flush();
      let expected = "payload";
      if (isBracketedPaste) {
        expected = `${CSI}200~payload`;
      }
      expect(new TextDecoder().decode(Uint8Array.from(received))).toBe(expected);
      input.accept(new TextEncoder().encode(`${ending.slice(split)}fresh`));
      if (isBracketedPaste) {
        expected += ending;
      }
      expect(new TextDecoder().decode(Uint8Array.from(received))).toBe(`${expected}fresh`);
    }
  }
});
