import { session } from "@seatd/workflow";

function researcherSession(name: string) {
  return session(name, {
    adapter: "acp",
    argv: ["agy", "acp"],
    cwd: ".",
    workspace: "isolated",
    interfaces: ["conversation@1", "prompt@1", "task@1"],
    actions: ["input", "permission", "question", "interrupt"],
  });
}

export const researcher = researcherSession("researcher");
export const astra = researcherSession("astra");
export const carbon = researcherSession("carbon");
export const brainstormer = researcherSession("brainstormer");
