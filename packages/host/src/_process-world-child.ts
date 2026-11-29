/*
 * The program a real ProcessWorld's terminal child runs (process-facts.contract.ts): it writes the device number its
 * standard input reports, one line, and then waits until it is ended. It holds nothing platform-bound.
 */
const WAIT_MS = 1_000_000;
const { rdev }: { readonly rdev: number } = await Bun.file(0).stat();
await Bun.write(Bun.stdout, `${rdev}\n`);
setInterval(() => undefined, WAIT_MS);
