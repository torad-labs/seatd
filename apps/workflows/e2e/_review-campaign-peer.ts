// Two ordinary JSONL roles. Neither receives a daemon handle. The examiner
// reads the candidate bytes independently, never the participant's verdict as a score.
interface Sample {
  readonly costs: readonly number[];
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
if (!(directory && role)) {
  throw new Error("Missing review binding");
}

interface Reply {
  readonly outcome: string;
  readonly fields: Readonly<Record<string, string | number | boolean>>;
}

const SUBJECT = /^[a-f0-9]{64}$/u;

function finding(reward: number): "green" | "red" {
  if (reward === 1) {
    return "green";
  }
  return "red";
}

async function reviewCandidate(message: Message): Promise<Reply> {
  const { subject, name } = message;
  if (!SUBJECT.test(subject) || message.arguments.subject !== subject) {
    throw new Error("Unbound review candidate");
  }
  const path = `${directory}/${subject}`;
  const bytes = await Bun.file(path).text();
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== subject) {
    throw new Error("Candidate changed after admission");
  }
  const sample: Sample = JSON.parse(bytes);
  const { costs, total, tree, suite, covered } = sample;
  const scratch = Bun.file(`${path}.trial`);
  if (name === "inspect" && (role === "production" || role === "fixture")) {
    if (role === "fixture") {
      await Bun.write(scratch, bytes);
    }
    const current = Bun.CryptoHasher.hash("sha256", JSON.stringify({ costs, total }), "hex");
    const passed = costs.reduce((sum, n) => sum + n, 0) === total;
    return {
      outcome: "Report",
      fields: { subject, current, tree, suite, complete: covered === costs.length, passed },
    };
  }
  if (name !== "grade" || role !== "examiner") {
    throw new Error(`Unexpected request to ${role}`);
  }
  return await grade(sample, scratch, bytes, message.arguments.kind);
}

async function grade(
  { costs, total, tree, suite, covered }: Sample,
  scratch: Bun.BunFile,
  bytes: string,
  kind: string | undefined,
): Promise<Reply> {
  const original = await scratch.text();
  await scratch.delete();
  const digest = Bun.CryptoHasher.hash("sha256", JSON.stringify({ costs, total }), "hex");
  if (original !== bytes || digest !== tree || suite !== "sum-v1" || covered !== costs.length) {
    return { outcome: "Missing", fields: { reason: "Unverified input or coverage" } };
  }
  let remainder = total;
  for (const cost of costs) {
    remainder -= cost;
  }
  const reward = Number(remainder === 0);
  if (kind !== finding(reward)) {
    return { outcome: "Missing", fields: { reason: "Mismatched finding" } };
  }
  return {
    outcome: "Verified",
    fields: { reward, evidence: digest, end: "terminated", cleaned: !(await scratch.exists()) },
  };
}

for await (const line of console) {
  const message: Message = JSON.parse(line);
  const reply = await reviewCandidate(message);
  await Bun.stdout.write(`${JSON.stringify({ id: message.id, ...reply })}\n`);
}

export {};
