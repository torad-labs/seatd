const [revision, log] = Bun.argv.slice(2);
if (!(revision && log)) {
  throw new Error("Missing provider revision or application ledger");
}
for await (const line of console) {
  const { id } = JSON.parse(line);
  const prior = await Bun.file(log).text();
  await Bun.write(log, `${prior}${JSON.stringify({ revision, id, pid: process.pid })}\n`);
  await Bun.stdout.write(`${JSON.stringify({ id, outcome: "Built", fields: {}, served: revision })}\n`);
  await Bun.connect<undefined>({
    unix: `${log}.gate`,
    socket: {
      open(socket: Bun.Socket<undefined>): void {
        socket.write("applied");
      },
      data(): void {
        process.exit(0);
      },
    },
  });
}
