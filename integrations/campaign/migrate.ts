// Explicit, source-only migration. Never run a campaign, write its state,
// stage a change or select a checkout on the caller's behalf.
import { sourcePatch } from "../source-patch.ts";
import { campaignPlan } from "./workflow/plan.ts";

const [action, root = "", ...extra] = Bun.argv.slice(2);
if (!action || !["check", "apply", "rollback"].includes(action) || !root || extra.length) {
  throw Error("Usage: bun migrate.ts check|apply|rollback CAMPAIGN_CHECKOUT");
}

function git(args: string[], input?: string) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root,
    env: { PATH: Bun.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) throw Error(result.stderr.toString().trim() || "git failed: " + args[0]);
  return result.stdout.toString().trimEnd();
}

if (git(["rev-parse", "--is-inside-work-tree"]) !== "true" || git(["rev-parse", "--show-prefix"])) {
  throw Error("Expected the root of an isolated campaign checkout");
}
const reverse = action === "rollback";
let patch = await sourcePatch(import.meta.dir + "/runner.edits", root, reverse);

const files = {
  "program.md": "SEATD-PROGRAM.md",
  "workflow/plan.ts": "src/workflow/plan.ts",
  "workflow/client.ts": "src/workflow/client.ts",
  "workflow/receipt.ts.in": "src/workflow/receipt.ts",
  "workflow/adapter.ts.in": "src/workflow/index.ts",
  "fixtures/fixture.ts.in": "tests/workflow/fixture.ts",
  "fixtures/pr.test.ts.in": "tests/workflow/pr.test.ts",
  "fixtures/workflow.test.ts.in": "tests/workflow/workflow.test.ts",
};
// Include the new files in the same all-or-nothing git apply as the hooks.
for (const [source, dest] of Object.entries(files)) {
  const path = "torad-campaign/" + dest;
  // Ship data, not the compiler, to the campaign runner. Recreate the same bytes on rollback.
  const text = source === "workflow/plan.ts" ? embeddedPlans() : await Bun.file(import.meta.dir + "/" + source).text();
  if (!text.endsWith("\n")) throw Error("Missing final newline: " + source);
  if (reverse && await Bun.file(root + "/" + path).text() !== text) {
    throw Error("Refusing to remove an edited file: " + path);
  }
  const lines = text.slice(0, -1).split("\n");
  patch += `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`;
  patch += `@@ -0,0 +1,${lines.length} @@\n+${lines.join("\n+")}\n`;
}
const args = ["apply", "--whitespace=error-all", ...(reverse ? ["--reverse"] : [])];
git([...args, "--check"], patch);
if (action !== "check") git(args, patch);
console.log("Campaign source " + action + " succeeded");

function embeddedPlans(): string {
  const plans = { branch: campaignPlan("branch"), pr: campaignPlan("pr") };
  return [
    "// Generated from the campaign program. No build-time SDK is needed here.",
    "const plans = " + JSON.stringify(plans, null, 2) + " as const;",
    "export type Stage = keyof typeof plans.pr.objective.contract.effects;",
    "export type Fact = { node: Stage; output: Record<string, unknown> };",
    "export type CampaignPlan = typeof plans[keyof typeof plans];",
    "export const campaignPlan = (mode: keyof typeof plans): CampaignPlan => plans[mode];",
    "",
  ].join("\n");
}
