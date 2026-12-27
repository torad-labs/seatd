// Two ordinary JSONL roles. Neither receives a daemon handle. The examiner
// reads the candidate bytes independently, never the participant's verdict as a score.
interface Sample {
  readonly items: readonly number[];
  readonly total: number;
  readonly tree: string;
  readonly suite: string;
  readonly covered: number;
}

interface Message {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly arguments: { readonly subject: string; readonly kind?: string };
}

const [role, directory] = Bun.argv.slice(2);
if (!directory || !role) {
  throw new Error("Missing review binding");
}

async function handle(message: Message) {
  const { subject, name } = message;
  if (!/^[a-f0-9]{64}$/u.test(subject) || message.arguments.subject !== subject) {
    throw new Error("Unbound review candidate");
  }
  const path = `${directory}/${subject}`;
  const bytes = await Bun.file(path).text();
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== subject) {
    throw new Error("Candidate changed after admission");
  }
  const sample: Sample = JSON.parse(bytes);
  const { items, total, tree, suite, covered } = sample;
  const scratch = Bun.file(path + ".trial");
  if (name === "inspect" && (role === "production" || role === "fixture")) {
    if (role === "fixture") {
      await Bun.write(scratch, bytes);
    }
    const current = Bun.CryptoHasher.hash("sha256", JSON.stringify({ items, total }), "hex");
    const passed = items.reduce((sum, n) => sum + n, 0) === total;
    return {
      outcome: "Report",
      fields: { subject, current, tree, suite, complete: covered === items.length, passed },
    };
  }
  if (name !== "grade" || role !== "examiner") {
    throw new Error("Unexpected request to " + role);
  }
  const original = await scratch.text();
  await scratch.delete();
  const digest = Bun.CryptoHasher.hash("sha256", JSON.stringify({ items, total }), "hex");
  if (original !== bytes || digest !== tree || suite !== "sum-v1" || covered !== items.length) {
    return { outcome: "Missing", fields: { reason: "Unverified input or coverage" } };
  }
  let remainder = total;
  for (const cost of items) {
    remainder -= cost;
  }
  const reward = Number(remainder === 0);
  if (message.arguments.kind !== (reward ? "green" : "red")) {
    return { outcome: "Missing", fields: { reason: "Mismatched finding" } };
  }
  return {
    outcome: "Verified",
    fields: { reward, evidence: digest, end: "terminated", cleaned: !(await scratch.exists()) },
  };
}

for await (const line of console) {
  const message: Message = JSON.parse(line);
  const reply = await handle(message);
  await Bun.stdout.write(JSON.stringify({ id: message.id, ...reply }) + "\n");
}

export {};
