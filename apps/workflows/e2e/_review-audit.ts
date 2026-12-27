import { git, head, initialTree, read } from "./_review-repository.ts";

interface Result {
  outcome: string;
  fields: Record<string, string | boolean>;
}

// Replay a guest request on an immutable tree. A redirect to settings without
// the sign-in hop exposes a private route that the public smoke suite misses.
function guestDestination(routes: Partial<Record<string, string>>): string {
  const account = routes["/account"];
  if (account === undefined || account === "") {
    throw new Error("No account route");
  }
  return routes[account] ?? account;
}

function regressionCode(
  routes: Partial<Record<string, string>>,
  isBaselineClean: boolean,
): "exposed" | "clear" {
  if (guestDestination(routes) === "/settings" && isBaselineClean) {
    return "exposed";
  }
  return "clear";
}

async function audit(repo: string, name: string, subject: string, contributor?: string): Promise<Result> {
  const baseline = read(repo, initialTree(repo));
  const routes: Partial<Record<string, string>> = read(repo, subject);
  const current = head(repo);
  const parent = git(repo, "rev-parse", "HEAD^^{tree}");
  if (parent !== subject || subject === current) {
    throw new Error("Audit must cover the prior revision after the next edit");
  }
  const applied = git(repo, "rev-parse", `${subject}:routes.json`);
  const proposed = await Bun.file(`${repo}/.git/proposed-${subject}`).text();
  const fields = {
    subject,
    split: "train",
    applied,
    proposed,
    baselineClean: guestDestination(baseline) === "/profile",
    unassisted: proposed === applied && git(repo, "status", "--porcelain") === "",
    completeContributors: git(repo, "diff", "--name-only", "HEAD~2", "HEAD^") === "routes.json",
  };
  if (name === "regression") {
    const code = regressionCode(routes, fields.baselineClean);
    return {
      outcome: "Regression",
      fields: { ...fields, suite: "guest@1", code },
    };
  }
  if (name !== "combined" || contributor !== current) {
    throw new Error("Unexpected contributor");
  }
  const guarded = read(repo, current);
  const proposedGuard = await Bun.file(`${repo}/.git/proposed-${current}`).text();
  const exact =
    proposedGuard === git(repo, "rev-parse", `${current}:routes.json`) &&
    git(repo, "diff", "--name-only", "HEAD^", "HEAD") === "routes.json" &&
    Bun.deepEquals(routes, { ...baseline, "/account": "/settings" }) &&
    Bun.deepEquals(guarded, { ...routes, "/settings": "/signin" });
  let code = "broken";
  if (guestDestination(guarded) === "/signin" && routes["/settings"] === undefined) {
    code = "guarded";
  }
  return {
    outcome: "Combined",
    fields: {
      ...fields,
      contributor,
      suite: "migration@1",
      code,
      completeContributors: exact && fields.completeContributors,
    },
  };
}

export { audit };
