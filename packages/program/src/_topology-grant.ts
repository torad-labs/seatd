import {
  type CheckObjective,
  compileReactions,
  type Endpoint,
  type ExtensionPort,
  type ProgramPlan,
} from "./reactions.policy.ts";

const REQUESTS = 4;

function endpoint(id: string, actions: readonly string[]): Endpoint {
  return {
    template: { id, cwd: "/lab", workspace: "isolated", argv: [id], adapter: "lab" },
    catalog: { adapter: "lab", revision: "r1" },
    actions,
    cleanupMs: 10,
  };
}

/** A parent whose open port pins `child`, and the grant a child is compiled against. */
function parentOf(
  child: CheckObjective,
  actions: readonly string[] = child.endpoint?.actions ?? [],
): { readonly parent: ProgramPlan; readonly grant: ExtensionPort } {
  const grant: ExtensionPort = {
    id: "branch",
    isOpenTopology: true,
    child,
    actions,
    reserveMs: 20,
  };
  const parent = compileReactions(
    "lab",
    [
      { id: "open", when: "program.started", intent: "inspect" },
      { id: "pass", when: "check.passed", intent: "success" },
      { id: "fail", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    {
      objective: {
        action: "inspect",
        timeoutMs: 130,
        endpoint: endpoint("reader", ["inspect"]),
        requires: [{ id: "branch", producer: "branch", generation: 1, after: [] }],
        extension: { maxActions: REQUESTS, maxChildren: 1, maxDepth: 1, maxProposals: 1, ports: [grant] },
      },
    },
  );
  return { parent, grant };
}

export { endpoint, parentOf, REQUESTS };
