import { cap, scope } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { type CheckObjective, on, program, reduce, spec } from "@seatd/program/program";
import { type CompiledSpec, compileSpec, recordWorkerCap } from "./_stream-driver-specs.ts";

const TIMEOUT_MS = 20_000;
const PLAN_LIMIT = 6;

/** Starts on `opened`, then arms the port `job.ready` arrives on only once `job.go` has come. */
function buildLateArmingSpec(cwd: string, workerPath: string, producerPath: string): CompiledSpec {
  const worker = recordWorkerCap(cwd, workerPath);
  const feed = cap.stream("feed", {
    source: "command",
    cmd: [process.execPath, producerPath],
    events: ["opened", "job.go", "job.ready"],
  });
  const scopes = [scope.keyed("jobs", { keyField: "id", policy: "replace-by-key", events: ["job.go"] })];
  const objective: CheckObjective = {
    action: "worker.record",
    timeoutMs: TIMEOUT_MS,
    caps: [worker.declaration, feed],
    scopes,
    requires: [{ id: "opened", producer: "feed", generation: 1, after: [], event: "opened" }],
    contract: spec({
      scope: "late-arming",
      limit: PLAN_LIMIT,
      proof: "job.ready",
      effects: {
        "worker.record": {
          input: { label: "string" },
          outcomes: { "worker.recorded": { label: "string" }, "worker.failed": {} },
        },
      },
      emits: { "job.go": { id: "string" } },
      awakeables: { "job.ready": { id: "string" }, "idle.wait": {} },
    }),
  };
  const source = program({
    name: "late-arming",
    caps: [worker, feed],
    scopes,
    initial: { ready: "" },
    reducers: [reduce({ id: "r-ready", when: "job.ready" }, { ready: "id" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ awakeable, stop }) =>
        awakeable("idle.wait", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-go", when: "job.go" }, ({ awakeable, stop }) =>
        awakeable("job.ready", { deadlineMs: TIMEOUT_MS, onExpire: stop("exhausted") }),
      ),
      on({ id: "on-idle", when: "idle.wait" }, ({ request }) =>
        request("worker.record", {}, { payload: { label: expr.lit("idle") } }),
      ),
      on({ id: "on-recorded", when: "worker.recorded" }, ({ stop }) => stop("failure")),
      on({ id: "on-failed", when: "worker.failed" }, ({ stop }) => stop("failure")),
      on({ id: "on-ready", when: "job.ready" }, ({ stop }) => stop("success")),
    ],
  });
  return compileSpec(source, objective);
}

export { buildLateArmingSpec };
