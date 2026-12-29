/** Lets work already queued as microtasks run, `turns` deep. */
export async function settle(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}
