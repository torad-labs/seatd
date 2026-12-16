/*
 * How the carried core reads many records without keeping anything else waiting (`acp-carried-folders.adapter.ts`).
 * A folder can record any number of rows and a recovery root can hold any number of folders, and every read of them
 * is synchronous: so they are read a bounded batch at a time, and the event loop is let turn between two batches.
 * What waits on it then, a control from Desktop or the launcher's death, is served before the next batch is read.
 */

/** How many records or folders are read before the event loop is let turn. */
const READ_AT_ONCE = 64;

/** Lets the event loop turn: what waits on it is served before the next batch. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** `listed` in the order given, in batches of at most `READ_AT_ONCE`. */
function batchesOf<Entry>(listed: readonly Entry[]): readonly (readonly Entry[])[] {
  const batches: (readonly Entry[])[] = [];
  for (let from = 0; from < listed.length; from += READ_AT_ONCE) {
    batches.push(listed.slice(from, from + READ_AT_ONCE));
  }
  return batches;
}

/**
 * Runs `each` on every batch of `listed` in order, the event loop turning after each batch, so that reading many
 * records keeps nothing else waiting for longer than one batch takes. Stops once `each` answers false.
 */
async function eachBatch<Entry>(
  listed: readonly Entry[],
  each: (batch: readonly Entry[]) => Promise<boolean> | boolean,
): Promise<void> {
  await batchesOf(listed).reduce(async (before: Promise<boolean>, batch): Promise<boolean> => {
    if (!(await before)) {
      return false;
    }
    const goesOn = await each(batch);
    await nextTurn();
    return goesOn;
  }, Promise.resolve(true));
}

export { batchesOf, eachBatch, nextTurn };
