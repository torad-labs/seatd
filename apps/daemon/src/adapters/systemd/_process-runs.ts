// How this folder's tests run a program to its end: what it printed on each of its outputs, and how it exited.

/** What a program printed on each of its outputs, and how it exited. */
interface Ran {
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: number;
}

/** Runs `argv` to its end, reading both of its outputs, so neither fills its pipe and holds the program up. */
export async function ran(argv: readonly string[]): Promise<Ran> {
  const subprocess = Bun.spawn({ cmd: [...argv], stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  return { stdout, stderr, exit };
}

/** What `argv` printed, however it exited, as a systemctl that answers about a scope already gone. */
export async function runToText(argv: readonly string[]): Promise<string> {
  return (await ran(argv)).stdout;
}
