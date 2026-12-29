const encoder = new TextEncoder();

/** A caller's input that comes as `texts`, with `afterFirst` run once the first of them went on. */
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

export { piecesOf };
