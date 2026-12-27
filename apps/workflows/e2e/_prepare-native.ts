import { publishDrain } from "../src/adapters/host-files/drain.adapter.ts";
import { publish } from "../src/adapters/host-files/workflow-files.adapter.ts";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";

const NATIVE: string = import.meta.path;

function hash(text: string): string {
  return Bun.CryptoHasher.hash("sha256", text, "hex");
}

// The application is the stored object, not a second write to an idempotency table.
async function commit<T>(path: string, candidate: T): Promise<T> {
  try {
    publishDrain(path, (stage) => publish(stage, JSON.stringify(candidate)));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
  }
  return await Bun.file(path).json();
}

interface Recipe {
  readonly source: string;
  readonly split: string;
  readonly seed: string;
  readonly generator: string;
}

interface Seal {
  readonly producer: Request;
  readonly bytes: string;
  readonly application: string;
}

function rows({ source, split, seed, generator }: Recipe): string {
  return JSON.stringify({
    source,
    split,
    seed,
    generator,
    cases: ["north", "south"].map((id, position) => ({ id, position, value: hash(seed + id) })),
  });
}

function sealed(home: string, run: string): string {
  return `${home}/sealed-${hash(run)}`;
}

function refusal(request: Request, outcome: string): Receipt {
  return { request, application: crypto.randomUUID(), outcome, fields: {} };
}

async function generate(home: string, request: Request): Promise<Receipt> {
  const { arguments: recipe }: { arguments: Recipe } = JSON.parse(request.payload);
  const path = sealed(home, request.run);
  const existing = Bun.file(path);
  let seal: Seal;
  if (await existing.exists()) {
    seal = await existing.json();
  } else {
    seal = await commit(path, { producer: request, bytes: rows(recipe), application: crypto.randomUUID() });
  }
  if (JSON.stringify(seal.producer) !== JSON.stringify(request)) {
    return refusal(request, "invalid");
  }
  return { request, application: seal.application, outcome: "sealed", fields: { digest: hash(seal.bytes) } };
}

async function audit(home: string, request: Request): Promise<Receipt> {
  const seal: Seal = await Bun.file(sealed(home, request.run)).json();
  const { arguments: recipe }: { arguments: Recipe } = JSON.parse(seal.producer.payload);
  const { arguments: input }: { arguments: { digest: string; split: string } } = JSON.parse(request.payload);
  const digest = hash(seal.bytes);
  if (
    seal.producer.run !== request.run ||
    seal.producer.action !== "generate" ||
    hash(seal.producer.payload) !== seal.producer.fingerprint ||
    input.split !== recipe.split ||
    input.digest !== digest ||
    seal.bytes !== rows(recipe)
  ) {
    return refusal(request, "rejected");
  }
  const panel = {
    schema: "gym/manifest@1",
    digest,
    producer: seal.application,
    split: input.split,
    members: ["north", "south"],
  };
  const manifest = JSON.stringify(panel);
  const key = hash(manifest);
  const record = await commit(`${home}/audit-${hash(request.run)}`, { manifest, digest, request });
  if (record.manifest !== manifest || JSON.stringify(record.request) !== JSON.stringify(request)) {
    return refusal(request, "rejected");
  }
  const stored = await commit(`${home}/${key}`, panel);
  if (hash(JSON.stringify(stored)) !== key) {
    return refusal(request, "rejected");
  }
  return { request, application: key, outcome: "audited", fields: { manifest: key } };
}

async function release(home: string, request: Request): Promise<Receipt> {
  const auditFile = Bun.file(`${home}/audit-${hash(request.run)}`);
  const record: { manifest: string; digest: string } = await auditFile.json();
  const { arguments: input }: { arguments: { manifest: string; digest: string } } = JSON.parse(
    request.payload,
  );
  const seal: Seal = await Bun.file(sealed(home, request.run)).json();
  if (
    hash(record.manifest) !== input.manifest ||
    (await Bun.file(`${home}/${input.manifest}`).text()) !== record.manifest ||
    input.digest !== record.digest ||
    hash(seal.bytes) !== input.digest
  ) {
    return refusal(request, "unpublished");
  }
  const receipt = { request, application: crypto.randomUUID(), outcome: "published", fields: {} };
  const native = {
    schema: "gym/receipt@1",
    phase: "prepare",
    batchId: "panel",
    invocationId: hash(JSON.stringify([request.run, request.operation])),
    fingerprint: request.fingerprint,
    cases: 2,
    disposition: "ready",
    manifest: {
      store: "local",
      key: input.manifest,
      sha256: input.manifest,
      bytes: new TextEncoder().encode(record.manifest).byteLength,
      schema: "gym/manifest@1",
    },
  };
  const committed = await commit(`${home}/publication`, { manifest: record.manifest, receipt, native });
  if (
    committed.manifest !== record.manifest ||
    JSON.stringify(committed.receipt.request) !== JSON.stringify(request)
  ) {
    return refusal(request, "unpublished");
  }
  return committed.receipt;
}

async function apply(home: string, request: Request): Promise<Receipt> {
  if (hash(request.payload) !== request.fingerprint) {
    throw new Error("Invalid request fingerprint");
  }
  switch (request.action) {
    case "generate":
      return await generate(home, request);
    case "audit":
      return await audit(home, request);
    case "publish":
      return await release(home, request);
    default:
      throw new Error("Unexpected preparation request");
  }
}

if (Bun.main === NATIVE) {
  if (Bun.argv[2] === "race") {
    process.send?.("ready");
  }
  const request: Request = await Bun.stdin.json();
  const receipt = await apply(process.cwd(), request);
  if (Bun.argv[2] === "crash" && receipt.outcome === "sealed") {
    process.kill(process.pid, "SIGKILL");
  }
  await Bun.stdout.write(JSON.stringify(receipt));
}

export { apply, hash, NATIVE, sealed };
