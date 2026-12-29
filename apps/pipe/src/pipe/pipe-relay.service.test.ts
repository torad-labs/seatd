import { expect, test } from "bun:test";
import { CONTROL_PREFIXES, isInitializeControlLine } from "./pipe-model-switch.policy.ts";
import {
  type ControlDecision,
  createRelay,
  type Insertion,
  type RelayOptions,
  type RelaySink,
} from "./pipe-relay.service.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TURN = "seatd's turn";

/** What reached the program's input, and a sink that fails every write once `isClosed` is set. */
function program(): { readonly sink: RelaySink; read(): string; close(): void } {
  const pieces: string[] = [];
  let isClosed = false;
  return {
    sink: {
      write: (bytes: Uint8Array): Promise<void> => {
        if (isClosed) {
          return Promise.reject(new Error("EPIPE"));
        }
        pieces.push(decoder.decode(bytes));
        return Promise.resolve();
      },
      end: (): void => undefined,
    },
    read: (): string => pieces.join(""),
    close: (): void => {
      isClosed = true;
    },
  };
}

async function* piecesOf(
  texts: readonly string[],
  afterFirst: () => Promise<void>,
): AsyncGenerator<Uint8Array> {
  const [first, ...rest] = texts;
  yield encoder.encode(first ?? "");
  await afterFirst();
  for (const text of rest) {
    yield encoder.encode(text);
  }
}

/** The caller's bytes cut as `texts`, with seatd's turn asked for once the first piece went on: what the program read, and whether the turn was written. */
async function relayed(texts: readonly string[]): Promise<{
  readonly read: string;
  readonly insertion: Insertion | "never asked";
  readonly isOpenAfterEof: boolean;
  readonly lateInsertion: Insertion;
}> {
  const target = program();
  const relay = createRelay(target.sink);
  let inserted: Promise<Insertion | "never asked"> = Promise.resolve("never asked");
  await relay.pump(
    piecesOf(texts, () => {
      inserted = relay.insert(TURN);
      return Promise.resolve();
    }),
  );
  return {
    read: target.read(),
    insertion: await inserted,
    isOpenAfterEof: relay.isOpen(),
    lateInsertion: await relay.insert(TURN),
  };
}

test("a turn waiting mid-line goes in after that line, however the caller's next lines are cut", async () => {
  const suffix = "o\nthree\n";
  const cuts = await Promise.all(
    Array.from({ length: suffix.length + 1 }, (_, at) =>
      relayed(["one\ntw", suffix.slice(0, at), suffix.slice(at)]),
    ),
  );
  expect(cuts).toEqual(
    cuts.map(() => ({
      read: `one\ntwo\n${TURN}\nthree\n`,
      insertion: "written",
      isOpenAfterEof: false,
      lateInsertion: "unwritten",
    })),
  );
});

test("a program that closed its input before the turn's write says it unwritten, and the relay stops", async () => {
  const target = program();
  const relay = createRelay(target.sink);
  let inserted: Promise<Insertion> | undefined;
  const pumping = relay.pump(
    piecesOf(["half a line", " and the rest\n"], () => {
      inserted = relay.insert(TURN);
      target.close();
      return Promise.resolve();
    }),
  );
  await expect(pumping).rejects.toThrow("EPIPE");
  expect(await inserted).toBe("unwritten");
  expect(target.read()).toBe("half a line");
});

const INITIALIZE = '{"type":"initialize","request_id":"init"}';
const DESKTOP_VERSION =
  '{"request_id":"v1","type":"control_request","request":{"subtype":"get_binary_version"}}';
const DESKTOP_INIT = '{"request_id":"i1","type":"control_request","request":{"subtype":"initialize"}}';
const SET_MODEL =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const DESKTOP_SET_MODEL =
  '{"request_id":"r2","type":"control_request","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const SPLIT_MID_PREFIX = 17;
const SPLIT_REQUEST_ID_PREFIX = 9;
const ONE_MIB = 1_048_576;

/** A control line crosses the translator's model prefix; every other control line is the program's. */
function switchingTo(next: RelaySink, gate?: Promise<void>): RelayOptions {
  return {
    controlPrefixes: CONTROL_PREFIXES,
    isInitLine: isInitializeControlLine,
    onControlLine: (line: string): ControlDecision => {
      if (line.includes('"set_model"') && line.includes("claude-antigravity--")) {
        return {
          swap: async (): Promise<RelaySink> => {
            await gate;
            return next;
          },
        };
      }
      return "pass";
    },
  };
}

test("Desktop request_id-first control lines swap cleanly and replay initialize even when another control arrived first", async () => {
  const old = program();
  const next = program();
  const relay = createRelay(old.sink, switchingTo(next.sink));
  const pass = [
    DESKTOP_VERSION,
    DESKTOP_INIT,
    '{"type":"control_request","request_id":"other","request":{"subtype":"interrupt"}}',
    SET_MODEL.replace("claude-antigravity--", "claude-"),
  ].join("\n");
  await relay.pump(
    piecesOf(
      [
        `${pass}\n${DESKTOP_SET_MODEL.slice(0, SPLIT_REQUEST_ID_PREFIX)}`,
        `${DESKTOP_SET_MODEL.slice(SPLIT_REQUEST_ID_PREFIX)}\n`,
      ],
      () => Promise.resolve(),
    ),
  );
  expect(old.read()).toBe(`${pass}\n`);
  expect(next.read()).toBe(`${DESKTOP_INIT}\n${DESKTOP_SET_MODEL}\n`);
});

test("a large user line streams immediately and the next control still swaps with type last", async () => {
  const old = program();
  const next = program();
  const reorderedSetModel =
    '{"extra":1,"request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"},"request_id":"r9","type":"control_request"}';
  const relay = createRelay(old.sink, switchingTo(next.sink));
  const partial = `${INITIALIZE}\n{"type":"user","message":"${"x".repeat(ONE_MIB)}`;
  await relay.pump(
    piecesOf([partial, `"}\n${reorderedSetModel}\n`], () => {
      expect(old.read()).toBe(partial);
      return Promise.resolve();
    }),
  );
  expect(old.read()).toBe(`${partial}"}\n`);
  expect(next.read()).toBe(`${INITIALIZE}\n${reorderedSetModel}\n`);
});

test("a relay that holds part of a line of the caller's has input pending until the line is whole", async () => {
  const relay = createRelay(program().sink, {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: () => "pass",
    decideUserLine: () => "pass",
  });
  const pending: boolean[] = [];
  async function* reads(): AsyncGenerator<Uint8Array> {
    for (const text of [`${INITIALIZE}\n`, '{"type":"user","message":"on its', ' way"}\n']) {
      yield encoder.encode(text);
      pending.push(relay.hasPendingInput());
    }
  }
  await relay.pump(reads());
  expect(pending).toEqual([false, true, false]);
});

test("a chunk that arrives mid-swap waits for the new program and never crosses to the old one", async () => {
  const old = program();
  const next = program();
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let isOriginalChild = true;
  const relay = createRelay(old.sink, {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: () => ({
      swap: async (): Promise<RelaySink> => {
        started.resolve();
        await gate.promise;
        isOriginalChild = false;
        return next.sink;
      },
    }),
  });
  const controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const source = new ReadableStream<Uint8Array>({
    start: (streamController: ReadableStreamDefaultController<Uint8Array>): void =>
      controller.resolve(streamController),
  });
  const pumping = relay.pump(source);
  const opened = await controller.promise;
  // The caller's next line arrives before the swap triggered by the split control finishes.
  opened.enqueue(encoder.encode(`${INITIALIZE}\n${SET_MODEL.slice(0, SPLIT_MID_PREFIX)}`));
  opened.enqueue(encoder.encode(`${SET_MODEL.slice(SPLIT_MID_PREFIX)}\n`));
  opened.enqueue(encoder.encode('{"type":"user","message":"after"}\n'));
  opened.close();
  await started.promise;
  expect(old.read()).toBe(`${INITIALIZE}\n`);
  expect(next.read()).toBe("");
  const relayedBeforeSwap = relay.insert(TURN, (): boolean => isOriginalChild);
  gate.resolve();
  await pumping;
  expect(await relayedBeforeSwap).toBe("replaced");
  expect(old.read()).toBe(`${INITIALIZE}\n`);
  expect(next.read()).toBe(`${INITIALIZE}\n${SET_MODEL}\n{"type":"user","message":"after"}\n`);
});

test("a turn whose own write fails may have reached the program in part, so it is said uncertain", async () => {
  const relay = createRelay({
    write: (bytes: Uint8Array): Promise<void> => {
      if (decoder.decode(bytes) === `${TURN}\n`) {
        return Promise.reject(new Error("EPIPE after a part"));
      }
      return Promise.resolve();
    },
    end: (): void => undefined,
  });
  let inserted: Promise<Insertion | "never asked"> = Promise.resolve("never asked");
  const pumping = relay.pump(
    piecesOf(["the caller's first line\n", "and another\n"], () => {
      inserted = relay.insert(TURN);
      return Promise.resolve();
    }),
  );
  // The failed line closes the relay, which then carries nothing more of the caller's.
  await pumping;
  expect(await inserted).toBe("uncertain");
  expect(relay.isOpen()).toBe(false);
});
