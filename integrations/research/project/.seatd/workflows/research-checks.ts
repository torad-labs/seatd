// No worker-supplied paths, argv or credentials. The Python reader shares the
// canonical validator with experiment_status; it never launches an experiment.
type Settings = { root: string; protocol: string; state: string; reader: string };

// The coordinator pins the TS bundle. Also bind the checkout-local Python
// reader and its project imports; don't silently run a modified validator.
export const readerModules = ["workflow", "workflow_facts", "workflow_observation", "runtime", "signals", "validator", "seatd", "door_proxy"];
export function readerDigest(root: string): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const name of readerModules) {
    const path = root + "/scripts/research_" + name + ".py";
    hash.update(process.getBuiltinModule("fs").readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}
type RecordData = Record<string, unknown>;

function read(settings: Settings, turn: RecordData, prior: RecordData) {
  if (readerDigest(settings.root) !== settings.reader) throw new Error("Research reader changed");
  const result = Bun.spawnSync(["python3", "-I", "-B", settings.root + "/scripts/research_workflow.py", "snapshot"], {
    cwd: settings.root, stdin: Buffer.from(JSON.stringify({ protocol: settings.protocol, turn, prior })),
    env: { PATH: process.env.PATH, SPLICE_PROJECT_ROOT: settings.root, XDG_STATE_HOME: settings.state },
    stdout: "pipe", stderr: "pipe",
  });
  if (!result.success) throw new Error("Research snapshot failed");
  return JSON.parse(result.stdout.toString());
}

export async function snapshot({ inputs: [settings, turn, prior] }: { inputs: [Settings, RecordData, RecordData] }) {
  let result = read(settings, turn, prior);
  if (result.pending) {
    // Listen before the second read: a publication concurrent with registration
    // cannot be lost. Never consume a signal meant for another subscriber.
    const fs = process.getBuiltinModule("fs");
    const { pending } = result;
    await new Promise<void>((resolve, reject) => {
      const watcher = fs.watch(fs.realpathSync(pending.directory), () => {
        if (fs.existsSync(pending.path)) finish();
      });
      function finish(err?: Error) {
        watcher.close();
        if (err) reject(err);
        else resolve();
      }
      watcher.on("error", finish);
      if (fs.existsSync(pending.path)) finish();
    });
    result = read(settings, turn, prior);
    if (result.pending) throw new Error("Missing supervisor receipt after notification");
  }
  return { outcome: "accepted", output: { settings, facts: result.facts, binding: result.binding } };
}

// A terminal turn can still own an outstanding supervisor. Reuse snapshot's
// exact channel binding and watch-before-read path, without another agent turn.
export function sameFraming(expected: RecordData, observed: RecordData): boolean {
  return ["protocol_path", "experiment_id", "topic", "protocol_sha256"].every(key =>
    typeof expected[key] === "string" && expected[key] !== "" && expected[key] === observed[key]);
}

export async function finalReceipt({ inputs: [settings, turn, prior, expected] }: {
  inputs: [Settings, RecordData, RecordData, RecordData];
}) {
  const { output: { facts, binding } } = await snapshot({ inputs: [settings, turn, prior] });
  const channel = turn.channel;
  const [receipt] = facts.receipts_since_wake;
  const ok = receipt?.channel === channel && receipt.ok === true && !facts.experiment.human_decision_pending
    && sameFraming(expected, binding);
  return { outcome: "accepted", output: { channel, ok } };
}

export function confirm({ inputs: [settings, expected, receipt] }: { inputs: [Settings, RecordData, RecordData] }) {
  const { binding, approval } = read(settings, {}, {});
  const valid = !!approval && approval === receipt.approval_sha256 && sameFraming(expected, binding);
  return { outcome: "accepted", output: { valid, approval: valid ? approval : "" } };
}
