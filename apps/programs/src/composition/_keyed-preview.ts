import { scope } from "@seatd/program/capabilities";
import { type CheckObjective, on, type ProgramPlan, program, reduce, spec } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";

const TIMEOUT_MS = 10_000;
const AWAKE_DEADLINE_MS = 500;

const baseBinding = {
  launch: "keyed-launch",
  realm: { run: "keyed-1", id: "root", revision: 1 },
  child: "keyed-worker",
  generation: 1,
} as const;

function buildKeyedPreview(isService = false): {
  readonly plan: ProgramPlan;
  readonly objective: CheckObjective;
} {
  const source = program({
    name: "preview-keyed",
    scopes: [
      scope.keyed("heads", {
        keyField: "head",
        policy: "replace-by-key",
        events: ["head.changed", "build.ready"],
      }),
    ],
    initial: { head: "" },
    reducers: [reduce({ id: "set-head", when: "head.changed" }, { head: "head" })],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("watch", {})),
      on({ id: "on-head", when: "head.changed" }, ({ awakeable, stop, onExit }) =>
        awakeable("build.ready", {
          deadlineMs: AWAKE_DEADLINE_MS,
          onExpire: stop("failure"),
          ...(!isService && {
            onExit: [
              onExit("release.lock", { reads: { head: "head" } }),
              onExit("stop.server", { reads: { head: "head" } }),
            ],
          }),
        }),
      ),
      on({ id: "on-ready", when: "build.ready" }, ({ stop }) => stop("success")),
      on({ id: "on-watched", when: "watched" }, ({ stop }) => stop("failure")),
    ],
  });
  const objective: CheckObjective = {
    ...(isService && { mode: "service" as const }),
    action: "watch",
    timeoutMs: TIMEOUT_MS,
    contract: spec({
      scope: "preview",
      limit: 4,
      proof: "build.ready",
      emits: { "head.changed": { head: "string" } },
      awakeables: { "build.ready": { head: "string" } },
      effects: { watch: { input: {}, outcomes: { watched: {} } } },
    }),
  };
  return { plan: compileProgram(source, objective), objective };
}

function admitPreview(journal: ReactionStore, run: string, isService: boolean): void {
  const { plan, objective } = buildKeyedPreview(isService);
  journal.admit(
    {
      run,
      principal: "host",
      launchKey: "keyed-launch",
      binding: baseBinding,
      input: "repo",
      version: 1,
      plan,
      objective,
    },
    0,
  );
}

export { admitPreview, baseBinding };
