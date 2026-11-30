import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";

/*
 * A client of its own process that asks one daemon for `list` again and again, each as soon as the last one is
 * answered, until its standard input closes. It then prints how many lists were answered and how many failed, as
 * JSON on one line, and exits.
 *
 * usage: bun _list-hammer.ts SOCKET_PATH TOKEN_PATH
 */

const [socketPath, tokenPath] = Bun.argv.slice(2);
if (socketPath === undefined || tokenPath === undefined) {
  throw new Error("usage: bun _list-hammer.ts SOCKET_PATH TOKEN_PATH");
}
const token: string = (await Bun.file(tokenPath).text()).trim();
const connected: Awaited<ReturnType<typeof createSeatdClient>> = await createSeatdClient({
  socketPath,
  token,
});
if (!connected.ok) {
  throw new Error(`the hammer could not connect: ${JSON.stringify(connected.error)}`);
}
const client: SeatdClient = connected.value;
const run: { isStopped: boolean } = { isStopped: false };
void (async (): Promise<void> => {
  for await (const _chunk of Bun.stdin.stream()) {
    // Nothing is read from it: its end is the signal to stop.
  }
  run.isStopped = true;
})().catch((error: unknown) => {
  run.isStopped = true;
  process.stderr.write(`list-hammer stdin watch failed: ${String(error)}\n`);
});
let answered = 0;
let failed = 0;
process.stdout.write("asking\n");
while (!run.isStopped) {
  const listed = await client.list();
  if (listed.ok) {
    answered += 1;
  } else {
    failed += 1;
  }
}
client.close();
process.stdout.write(`${JSON.stringify({ answered, failed })}\n`);
