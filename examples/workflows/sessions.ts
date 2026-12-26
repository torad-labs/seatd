import { cap } from "@seatd/workflow/capabilities";
import type { EndpointCapability } from "@seatd/workflow/capabilities";

function researcherCap(name: string, actions: readonly string[]): EndpointCapability {
  return cap.endpoint(name, {
    kind: "pipe-agent",
    mode: "exclusive",
    endpoint: {
      template: { id: name, adapter: "agy", argv: ["agy"], cwd: "/work", workspace: "isolated" },
      catalog: { adapter: "agy", revision: "1" },
      actions,
      cleanupMs: 5000,
    },
  });
}

export const researcher: EndpointCapability = researcherCap("researcher", [
  "draft",
  "approval",
  "lock",
  "measure",
  "wrapup",
  "answer",
]);
export const astra: EndpointCapability = researcherCap("astra", ["review"]);
export const carbon: EndpointCapability = researcherCap("carbon", ["review"]);
export const brainstormer: EndpointCapability = researcherCap("brainstormer", ["brainstorm"]);
