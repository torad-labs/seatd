/** Stateful JSONL service fixture exercising mid-request provider death and recovery. */
const providerLossService: string = import.meta.path;

interface IncomingCall {
  readonly id: string;
  readonly name: string;
  readonly client?: { readonly snapshot?: string };
}

async function logCall(logPath: string, entry: Record<string, unknown>): Promise<number> {
  const file = Bun.file(logPath);
  let prior = "";
  if (await file.exists()) {
    prior = await file.text();
  }
  const next = `${prior}${JSON.stringify(entry)}\n`;
  await Bun.write(logPath, next);
  return next
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line): { name: string } => JSON.parse(line))
    .filter((row) => row.name === entry.name).length;
}

async function handleAsk(
  dir: string,
  options: { readonly mode: string; readonly id: string; readonly count: number; readonly served: string },
): Promise<void> {
  const { mode, id, count, served } = options;
  if (mode === "stop-and-kill" && count === 1) {
    await Bun.write(`${dir}/ask-1.started`, String(process.pid));
    // Stay open in flight until the test sends SIGSTOP then SIGKILL.
    await new Promise<never>(() => undefined);
  }
  const answer = `${JSON.stringify({ id, outcome: "Granted", fields: { pid: process.pid, attempt: count }, served })}\n`;
  await Bun.stdout.write(answer);
  if (mode === "reply-then-die" && count === 1) {
    process.exit(1);
  }
}

async function handleMutate(
  dir: string,
  options: { readonly mode: string; readonly id: string; readonly served: string },
): Promise<void> {
  const { mode, id, served } = options;
  if (mode === "kill-unmarked") {
    await Bun.write(`${dir}/mutate.started`, String(process.pid));
    await new Promise<never>(() => undefined);
  }
  const answer = `${JSON.stringify({ id, outcome: "Mutated", fields: { pid: process.pid }, served })}\n`;
  await Bun.stdout.write(answer);
}

async function runService(mode: string, dir: string): Promise<void> {
  const logPath = `${dir}/calls.jsonl`;
  for await (const line of console) {
    const { id, name, client }: IncomingCall = JSON.parse(line);
    const served = client?.snapshot ?? "1";
    const count = await logCall(logPath, { id, name, pid: process.pid });
    if (name === "ask") {
      await handleAsk(dir, { mode, id, count, served });
    } else if (name === "mutate") {
      await handleMutate(dir, { mode, id, served });
    }
  }
}

if (Bun.main === providerLossService) {
  const [mode, dir] = Bun.argv.slice(2);
  if (!(mode && dir)) {
    throw new Error("Expected <mode> <dir>");
  }
  await runService(mode, dir);
}

export { providerLossService };
