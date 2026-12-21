import { expect, test } from "bun:test";
import { CONTROL_PREFIXES } from "./pipe-model-switch.policy.ts";
import { createRelay, type Insertion } from "./pipe-relay.service.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TURN = "seatd's turn";

test("managed input can start at a clean boundary without faking caller readiness", async () => {
  let received = "";
  const relay = createRelay({
    write(bytes: Uint8Array): void {
      received += decoder.decode(bytes);
    },
    end: (): void => undefined,
  });
  const ordinary = relay.insert("ordinary");
  expect(await relay.insertManaged("socket\n")).toBe("written");
  expect(relay.hasFirstLine()).toBe(false);
  expect(received).toBe("socket\n");
  let stale: Promise<Insertion> | undefined;
  await relay.pump(
    piecesOf(["half", " line\n"], () => {
      stale = relay.insertManaged("late", () => false);
      expect(received).toBe("socket\nhalf");
      return Promise.resolve();
    }),
  );
  expect(await stale).toBe("replaced");
  expect(await ordinary).toBe("written");
  expect(received).toBe("socket\nhalf line\nordinary\n");
});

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

test("a write failure the seat takes over says a waiting line uncertain, and the relay stays open for the caller", async () => {
  const written: string[] = [];
  const relay = createRelay(
    {
      write: (bytes: Uint8Array): Promise<void> => {
        const text = decoder.decode(bytes);
        if (text === `${TURN}\n`) {
          return Promise.reject(new Error("EPIPE"));
        }
        written.push(text);
        return Promise.resolve();
      },
      end: (): void => undefined,
    },
    {
      controlPrefixes: CONTROL_PREFIXES,
      onControlLine: () => "pass",
      onWriteFailed: () => true,
    },
  );
  let inserted: Promise<Insertion | "never asked"> = Promise.resolve("never asked");
  let isOpenAfter = false;
  await relay.pump(
    piecesOf(["first line\n", "second line\n", "third line\n"], async () => {
      inserted = relay.insert(TURN);
      await inserted;
      isOpenAfter = relay.isOpen();
    }),
  );
  expect(await inserted).toBe("uncertain");
  expect(isOpenAfter).toBe(true);
  expect(written.join("")).toBe("first line\nsecond line\nthird line\n");
});
