import { expect, test } from "bun:test";
import { CSI, fixture, RIGHT_COL, target } from "./_workspace-input.ts";
import { WorkspaceInput } from "./workspace-input.policy.ts";
import type { WorkspaceInputSnapshot, WorkspaceInputTarget } from "./workspace-input.types.ts";

const FAR_COL = 100;
const LONG_PASTE_COUNT = 5000;
test("a focus chord and following input in the same kernel read target the selected pane", () => {
  const run = fixture();
  run.input.accept(new TextEncoder().encode(`left${String.fromCharCode(1)}oright`));
  expect(run.writes).toEqual([
    { pane: "left", text: "left" },
    { pane: "right", text: "right" },
  ]);
});
test("an entire split paste retains its originating pane and contains literal command chords", () => {
  const run = fixture();
  run.input.accept(new TextEncoder().encode("\u001b[20"));
  run.input.flush();
  run.focus(target("right", RIGHT_COL));
  run.input.accept(new TextEncoder().encode(`0~hello${String.fromCharCode(1)}d${CSI}<0;25;2M`));
  run.input.accept(new TextEncoder().encode(`${CSI}201~after`));
  expect(
    run.writes
      .filter((write) => write.pane === "left")
      .map((write) => write.text)
      .join(""),
  ).toBe(`${CSI}200~hello${String.fromCharCode(1)}d${CSI}<0;25;2M${CSI}201~`);
  expect(run.writes.at(-1)).toEqual({ pane: "right", text: "after" });
  expect(run.actions).toEqual([]);
});
test("split mouse bytes keep the original pane rectangle and canonical crop origin", () => {
  const run = fixture();
  run.input.accept(new TextEncoder().encode("\u001b[<0;25;"));
  run.input.flush();
  run.focus(target("left", FAR_COL));
  run.input.accept(new TextEncoder().encode("3M"));
  expect(run.writes).toEqual([{ pane: "right", text: "\u001b[<0;11;11M" }]);
});
test("separator mouse hits and pre-receipt mouse reports never become program input", () => {
  const run = fixture();
  run.input.accept(new TextEncoder().encode("\u001b[<0;21;3M"));
  expect(run.writes).toEqual([]);
});
test("a paste uses one write per kernel read and leaves UTF-8 bytes untouched", () => {
  const run = fixture();
  const text = `\u001b[200~${"é🌍".repeat(LONG_PASTE_COUNT)}\u001b[201~`;
  run.input.accept(new TextEncoder().encode(text));
  expect(run.writes).toHaveLength(1);
  expect(run.writes[0]?.text).toBe(text);
});
test("an ordinary UTF-8 character split across focus changes stays with its original pane", () => {
  const left = target("left");
  const right = target("right", RIGHT_COL);
  let focused = left;
  const received = new Map<string, number[]>();
  const input = new WorkspaceInput({
    prefix: String.fromCharCode(1),
    snapshot: (): WorkspaceInputSnapshot => ({ focused, panes: [left, right] }),
    send: (pane: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      const key = pane?.paneId ?? "missing";
      received.set(key, [...(received.get(key) ?? []), ...bytes]);
    },
    action: (): "continue" => "continue",
    focus: (): void => {
      /* Focus moves through the separate viewer action below. */
    },
  });
  const character = new TextEncoder().encode("🌍");
  input.accept(character.subarray(0, 1));
  focused = right;
  input.accept(character.subarray(1));
  input.accept(new TextEncoder().encode("after"));
  expect(new TextDecoder().decode(Uint8Array.from(received.get("left") ?? []))).toBe("🌍");
  expect(new TextDecoder().decode(Uint8Array.from(received.get("right") ?? []))).toBe("after");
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
  for (const character of ["é", "界", "🌍"]) {
    focused = left;
    input.accept(Uint8Array.of(1));
    focused = right;
    const bytes = new TextEncoder().encode(character);
    input.accept(bytes.subarray(0, 1));
    // The pane is recreated with the same ID and reconnect epoch before continuation.
    focused = target("left");
    input.accept(bytes.subarray(1));
  }
  expect(Uint8Array.from(received.get(left) ?? [])).toEqual(
    new TextEncoder().encode("\u0001é\u0001界\u0001🌍"),
  );
  expect(received.has(right)).toBe(false);
  input.accept(new TextEncoder().encode("after"));
  expect(new TextDecoder().decode(Uint8Array.from(received.get(focused) ?? []))).toBe("after");
});

test("coalescing separates a captured paste from a replacement view with the same pane and epoch", () => {
  const original = target("left");
  const replacement = { ...original, lifetime: Symbol("replacement pane view") };
  let focused = original;
  const received: Array<{ readonly pane: WorkspaceInputTarget | undefined; readonly text: string }> = [];
  const input = new WorkspaceInput({
    prefix: "\u0001",
    snapshot: (): WorkspaceInputSnapshot => ({ focused, panes: [focused] }),
    send: (pane: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      received.push({ pane, text: new TextDecoder().decode(bytes) });
    },
    action: (): "continue" => "continue",
    focus: (): void => {
      // This test changes focus through its explicit snapshots.
    },
  });
  input.accept(new TextEncoder().encode(`${CSI}200~before`));
  focused = replacement;
  input.accept(new TextEncoder().encode(`stale${CSI}201~fresh`));
  expect(received).toEqual([
    { pane: original, text: `${CSI}200~before` },
    { pane: original, text: `stale${CSI}201~` },
    { pane: replacement, text: "fresh" },
  ]);
});

test("a timed-out bare Escape preserves a later independent workspace chord", () => {
  for (const key of ["o", "d"]) {
    const run = fixture();
    run.input.accept(new TextEncoder().encode("\u001b"));
    run.input.flush();
    run.input.accept(new TextEncoder().encode(`\u0001${key}`));
    expect(run.actions).toEqual([key]);
    expect(run.writes).toEqual([{ pane: "left", text: "\u001b" }]);
  }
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

test("an unknown prefix followed by escaped UTF-8 retains the prefix owner across focus changes", () => {
  const run = fixture();
  run.input.accept(Uint8Array.of(1));
  run.focus(target("right", RIGHT_COL));
  for (const byte of new TextEncoder().encode("\u001bé")) {
    run.input.accept(Uint8Array.of(byte));
  }
  expect(Uint8Array.from(run.received.get("left") ?? [])).toEqual(new TextEncoder().encode("\u0001\u001bé"));
  expect(run.received.has("right")).toBe(false);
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
});

test("SS3 keys and Escape-prefixed UTF-8 retain their initial pane through every split and timeout", () => {
  for (const sequence of ["\u001bOA", "\u001bOP", "\u001bé", "\u001b界", "\u001b🌍"]) {
    const bytes = new TextEncoder().encode(sequence);
    for (let split = 1; split < bytes.length; split += 1) {
      const run = fixture();
      run.input.accept(bytes.subarray(0, split));
      run.input.flush();
      run.focus(target("right", RIGHT_COL));
      run.input.accept(bytes.subarray(split));
      run.input.accept(new TextEncoder().encode("fresh"));
      expect(run.writes.filter((write) => write.pane === "right")).toEqual([
        { pane: "right", text: "fresh" },
      ]);
      expect(Uint8Array.from(run.received.get("left") ?? [])).toEqual(bytes);
      expect(run.actions).toEqual([]);
    }
  }
});

test("a new complete paste or mouse report after a timed Escape starts its own terminal unit", () => {
  const run = fixture();
  run.input.accept(new TextEncoder().encode("\u001b"));
  run.input.flush();
  const paste = `${CSI}200~\u0001o\u0001d${CSI}201~`;
  run.input.accept(new TextEncoder().encode(paste));
  expect(run.actions).toEqual([]);
  expect(run.writes.map((write) => write.text).join("")).toBe(`\u001b${paste}`);
  run.input.accept(new TextEncoder().encode("\u001b"));
  run.input.flush();
  run.input.accept(new TextEncoder().encode(`${CSI}<0;25;3M`));
  expect(run.writes.at(-1)).toEqual({ pane: "right", text: `${CSI}<0;11;11M` });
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
