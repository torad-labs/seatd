import { type BoundPlan, subscriptionsFor } from "./signal-bindings.policy.ts";
import { bindSignals, exportEligibility } from "./signal-rules.policy.ts";
import { type ScheduledUse, SqliteSignalStore, type UseSchedule } from "./signal-store.sqlite.ts";
import { transferValue } from "./signal-transfer.policy.ts";

type Binding = Parameters<typeof bindSignals>[0];
type Request =
  | { readonly plan: BoundPlan }
  | { readonly binding: Binding }
  | { readonly evidence: Parameters<typeof exportEligibility> }
  | { readonly schedule: UseSchedule }
  | { readonly comparisons: readonly Parameters<typeof transferValue>[] };

function consume(request: Request): unknown {
  if ("schedule" in request) {
    using store = new SqliteSignalStore(":memory:");
    return store.consumption.plan(request.schedule);
  }
  if ("plan" in request) {
    return subscriptionsFor("sample", request.plan);
  }
  if ("binding" in request) {
    return bindSignals(request.binding);
  }
  if ("evidence" in request) {
    return exportEligibility(...request.evidence);
  }
  return request.comparisons.map(([report, author]) => transferValue(report, author) ?? "unresolved");
}

if (process.argv[1] === import.meta.path) {
  const request: Request = await Bun.stdin.json();
  await Bun.write(Bun.stdout, JSON.stringify(consume(request)));
}

function response(request: Request): string {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return child.stdout.toString();
}

function signalConsumer(request: { readonly schedule: UseSchedule }): ScheduledUse[];
function signalConsumer(request: Request): unknown;
function signalConsumer(request: Request): unknown {
  return JSON.parse(response(request));
}

function publishedBinding(binding: Binding): ReturnType<typeof bindSignals> {
  return JSON.parse(response({ binding }));
}

export { publishedBinding, signalConsumer };
