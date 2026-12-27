const aisles = new Map([["AB-123", "A7"], ["CD-456", "C2"]]);
const served = "1";

for await (const line of console) {
  const { id, name, arguments: input, client } = JSON.parse(line);
  if (name !== "lookup" || client.namespace !== "warehouse") throw Error("Unknown catalog request");
  const aisle = aisles.get(input.sku);
  const reply = aisle ? { outcome: "Found", fields: { aisle } } : { outcome: "Missing", fields: {} };
  await Bun.stdout.write(JSON.stringify({ id, served, ...reply }) + "\n");
}

export {};
