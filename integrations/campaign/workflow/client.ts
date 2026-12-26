import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CampaignPlan, Fact } from "./plan.ts";
import { digest } from "./receipt.ts";

export type WorkflowMode = "legacy" | "observe" | "seatd";
export function isMode(value: unknown): value is WorkflowMode {
  return value === "legacy" || value === "observe" || value === "seatd";
}

// Called under the same exclusive watcher lock used by operator-MCP. A
// restart without flags must never silently drop an active workflow fence.
export function workflowMode(dir: string, requested?: WorkflowMode): WorkflowMode {
  const path = join(dir, "workflow-mode");
  if (requested) {
    const stagedMode = path + "." + crypto.randomUUID();
    writeFileSync(stagedMode, requested, { flag: "wx", mode: 0o600 });
    renameSync(stagedMode, path);
    return requested;
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "legacy";
  const mode = stat.isFile() && readFileSync(path, "utf8");
  if (!isMode(mode)) throw Error("Invalid campaign workflow mode");
  return mode;
}

export type ProgramRequest = {
  operation: string;
  action: string;
  family?: string;
  payload: string;
};

export type ProgramAnswer = { request: ProgramRequest; fact: Fact };

export interface WorkflowClient {
  run(id: string, plan: CampaignPlan): Promise<unknown>;
  answer(id: string, reply: ProgramAnswer): Promise<unknown>;
}

export class SeatdWorkflowClient implements WorkflowClient {
  private readonly dir: string;
  private readonly command: readonly string[];

  constructor(dir: string, command: readonly string[] = ["seatd", "workflow"]) {
    this.dir = dir;
    this.command = command;
  }

  private async call(args: string[]): Promise<unknown> {
    const { PATH, HOME, SEATD_ROOT, TORAD_FLEET_ROOT, XDG_RUNTIME_DIR } = process.env;
    const env: Record<string, string | undefined> = { PATH, HOME, SEATD_ROOT, TORAD_FLEET_ROOT, XDG_RUNTIME_DIR };
    // Keep both spellings for seatd's own conflict and attach-precedence
    // checks. Dropping an explicit principal selects the host file instead.
    for (const name of ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN", "SEATD_ATTACH_TOKEN", "TORAD_ATTACH_TOKEN"]) {
      const credential = process.env[name];
      if (credential === undefined) continue;
      if (!credential.trim()) throw Error("Empty workflow credential");
      env[name] = credential;
    }
    const child = Bun.spawn([...this.command, ...args, "--json"], {
      env, stdin: "ignore", stdout: "pipe", stderr: "ignore",
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      const [status, json] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      if (status !== 0) throw Error("seatd workflow " + args[0] + " failed");
      return JSON.parse(json);
    } finally {
      clearTimeout(timer);
    }
  }

  async run(id: string, plan: CampaignPlan) {
    const planDir = mkdtempSync(join(this.dir, ".workflow-"));
    try {
      const planPath = join(planDir, "plan.json");
      const specPath = join(planDir, "spec.json");
      writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600, flag: "wx" });
      writeFileSync(specPath, JSON.stringify(plan.objective), { mode: 0o600, flag: "wx" });
      // Idempotent create-or-read; a different plan or objective for this id is refused.
      await this.call(["run", planPath, id, "--spec", specPath, "--id", id]);
      return await this.call(["show", id]);
    } finally {
      rmSync(planDir, { recursive: true, force: true });
    }
  }

  async answer(id: string, { request, fact }: ProgramAnswer) {
    const receiptDir = mkdtempSync(join(this.dir, ".workflow-"));
    try {
      const path = join(receiptDir, "receipt.json");
      const receipt = {
        request,
        application: digest([id, fact.node, fact.output]),
        outcome: "stage." + fact.node,
        fields: fact.output,
      };
      writeFileSync(path, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
      await this.call(["answer", id, path]);
      return await this.call(["show", id]);
    } finally {
      rmSync(receiptDir, { recursive: true, force: true });
    }
  }
}
