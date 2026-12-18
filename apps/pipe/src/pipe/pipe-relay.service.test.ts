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
async function relayed(
  texts: readonly string[],
): Promise<{ readonly read: string; readonly insertion: Insertion | "never asked" }> {
  const target = program();
  const relay = createRelay(target.sink);
  let inserted: Promise<Insertion | "never asked"> = Promise.resolve("never asked");
  await relay.pump(
    piecesOf(texts, () => {
      inserted = relay.insert(TURN);
      return Promise.resolve();
    }),
  );
  return { read: target.read(), insertion: await inserted };
}

test("a turn waiting mid-line goes in after that line, however the caller's next lines are cut", async () => {
  const first = await relayed(["one\ntw", "o\nthree\n"]);
  const second = await relayed(["one\ntw", "o\n", "three\n"]);
  expect(first).toEqual({ read: `one\ntwo\n${TURN}\nthree\n`, insertion: "written" });
  expect(second).toEqual(first);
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

test("once its caller closed its end the relay is closed, and takes no line", async () => {
  const target = program();
  const relay = createRelay(target.sink);
  await relay.pump(piecesOf(["the caller's only line\n"], () => Promise.resolve()));
  expect(relay.isOpen()).toBe(false);
  expect(await relay.insert(TURN)).toBe("unwritten");
});

const INITIALIZE = '{"type":"initialize","request_id":"init"}';
const DESKTOP_VERSION =
  '{"request_id":"v1","type":"control_request","request":{"subtype":"get_binary_version"}}';
const DESKTOP_INIT = '{"request_id":"i1","type":"control_request","request":{"subtype":"initialize"}}';
const SET_MODEL =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const DESKTOP_SET_MODEL =
  '{"request_id":"r2","type":"control_request","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const OTHER_CONTROL = '{"type":"control_request","request_id":"r2","request":{"subtype":"interrupt"}}';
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

test("a control line split across chunks is held whole, never written to the old program", async () => {
  const old = program();
  const next = program();
  const relay = createRelay(old.sink, switchingTo(next.sink));
  await relay.pump(
    piecesOf(
      [`${INITIALIZE}\n${SET_MODEL.slice(0, SPLIT_MID_PREFIX)}`, `${SET_MODEL.slice(SPLIT_MID_PREFIX)}\n`],
      () => Promise.resolve(),
    ),
  );
  expect(old.read()).toBe(`${INITIALIZE}\n`);
  expect(next.read()).toBe(`${INITIALIZE}\n${SET_MODEL}\n`);
});

test("Desktop request_id-first control lines swap cleanly and replay initialize even when another control arrived first", async () => {
  const old = program();
  const next = program();
  const relay = createRelay(old.sink, switchingTo(next.sink));
  await relay.pump(
    piecesOf(
      [
        `${DESKTOP_VERSION}\n${DESKTOP_INIT}\n${DESKTOP_SET_MODEL.slice(0, SPLIT_REQUEST_ID_PREFIX)}`,
        `${DESKTOP_SET_MODEL.slice(SPLIT_REQUEST_ID_PREFIX)}\n`,
      ],
      () => Promise.resolve(),
    ),
  );
  expect(old.read()).toBe(`${DESKTOP_VERSION}\n${DESKTOP_INIT}\n`);
  expect(next.read()).toBe(`${DESKTOP_INIT}\n${DESKTOP_SET_MODEL}\n`);
});

test("a large line that is not a control line streams through as it arrives, without being held to its end", async () => {
  const old = program();
  let isSwapAsked = false;
  const options: RelayOptions = {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: () => {
      isSwapAsked = true;
      return "pass";
    },
  };
  const relay = createRelay(old.sink, options);
  const head = `{"type":"user","message":"${"x".repeat(ONE_MIB)}`;
  const tail = '"}\n';
  let readBeforeTail = "";
  await relay.pump(
    piecesOf([head, tail], () => {
      readBeforeTail = old.read();
      return Promise.resolve();
    }),
  );
  expect(isSwapAsked).toBe(false);
  expect(readBeforeTail).toBe(head);
  expect(old.read()).toBe(`${head}${tail}`);
});

test("a control line that does not cross goes to the program running, whole", async () => {
  const old = program();
  const next = program();
  const relay = createRelay(old.sink, switchingTo(next.sink));
  await relay.pump(
    piecesOf(
      [`${INITIALIZE}\n${OTHER_CONTROL}\n${SET_MODEL.replace("claude-antigravity--", "claude-")}\n`],
      () => Promise.resolve(),
    ),
  );
  expect(old.read()).toBe(
    `${INITIALIZE}\n${OTHER_CONTROL}\n${SET_MODEL.replace("claude-antigravity--", "claude-")}\n`,
  );
  expect(next.read()).toBe("");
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
  // Both chunks arrive (are enqueued) before the swap finishes: the second is the caller's next line.
  opened.enqueue(encoder.encode(`${INITIALIZE}\n${SET_MODEL}\n`));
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

test("swaps cleanly when a control request places keys in arbitrary order before type", async () => {
  const old = program();
  const next = program();
  const reorderedSetModel =
    '{"extra":1,"request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"},"request_id":"r9","type":"control_request"}';
  const relay = createRelay(old.sink, switchingTo(next.sink));
  await relay.pump(piecesOf([`${INITIALIZE}\n${reorderedSetModel}\n`], () => Promise.resolve()));
  expect(old.read()).toBe(`${INITIALIZE}\n`);
  expect(next.read()).toBe(`${INITIALIZE}\n${reorderedSetModel}\n`);
});

test("triggers onFailed when writing replayed init to the replacement sink rejects post-swap", async () => {
  const old = program();
  const broken = program();
  broken.close();
  let hasFailed = false;
  const relay = createRelay(old.sink, {
    controlPrefixes: CONTROL_PREFIXES,
    onControlLine: () => ({
      swap: (): Promise<RelaySink> => Promise.resolve(broken.sink),
      onFailed: (): void => {
        hasFailed = true;
      },
    }),
  });
  await expect(
    relay.pump(piecesOf([`${INITIALIZE}\n${SET_MODEL}\n`], () => Promise.resolve())),
  ).rejects.toThrow("EPIPE");
  expect(hasFailed).toBe(true);
  expect(relay.isOpen()).toBe(false);
});
