// Each endpoint gets one private transport route. Only the host binding can open the journal.
const PEER: string = import.meta.path;
if (Bun.main === PEER) {
  const [, , unix, route] = process.argv;
  if (!(unix && route)) {
    throw new Error("Missing private binding route");
  }
  for await (const line of console) {
    const response = await fetch(`http://localhost/${route}`, { unix, method: "POST", body: line });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(body);
    }
    await Bun.stdout.write(`${body}\n`);
  }
}

export { PEER };
