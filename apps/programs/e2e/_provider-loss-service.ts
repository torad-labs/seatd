/** Stateful JSONL service fixture exercising mid-request provider death and recovery. */
const [mode, dir] = Bun.argv.slice(2);
if (!(mode && dir)) {
  throw new Error("Expected <mode> <dir>");
}

const logPath = `${dir}/calls.jsonl`;
const firstAskMarker = `${dir}/ask-1.started`;
const mutateMarker = `${dir}/mutate.started`;

async function logCall(entry: Record<string, unknown>): Promise<number> {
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

for await (const line of console) {
  const { id, name, client }: { id: string; name: string; client?: { snapshot?: string } } = JSON.parse(line);
  const served = client?.snapshot ?? "1";
  const count = await logCall({ id, name, pid: process.pid });

  if (name === "ask") {
    if (mode === "stop-and-kill" && count === 1) {
      await Bun.write(firstAskMarker, String(process.pid));
      // Stay open in flight until the test sends SIGSTOP then SIGKILL.
      await new Promise<never>(() => undefined);
    }
    const answer = `${JSON.stringify({ id, outcome: "Granted", fields: { pid: process.pid, attempt: count }, served })}\n`;
    await Bun.stdout.write(answer);
    if (mode === "reply-then-die" && count === 1) {
      process.exit(1);
    }
  } else if (name === "mutate") {
    if (mode === "kill-unmarked") {
      await Bun.write(mutateMarker, String(process.pid));
      await new Promise<never>(() => undefined);
    }
    const answer = `${JSON.stringify({ id, outcome: "Mutated", fields: { pid: process.pid }, served })}\n`;
    await Bun.stdout.write(answer);
  }
}
