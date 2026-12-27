import { bindSignals } from "./signal-rules.policy.ts";
import type { Rule, SignalSubscription } from "./signals.types.ts";

type BoundRule = Pick<Rule, "on" | "issuer" | "suite" | "translate" | "label" | "values" | "credit">;

interface BoundEndpoint {
  readonly template: { readonly id: string };
  readonly signals?: readonly BoundRule[];
}

// Structural so an external subscriber needs neither the SDK nor a daemon.
interface BoundPlan {
  readonly endpoint?: BoundEndpoint;
  readonly caps?: readonly { readonly id: string; readonly endpoint?: BoundEndpoint }[];
}

const RETENTION = 4096;
const MAX_IDENTIFIER = 128;

function subscriberId(id: string): string {
  const name = `binding-${id}`;
  if (name.length > MAX_IDENTIFIER) {
    return `binding-:${Bun.CryptoHasher.hash("sha256", id, "hex")}`;
  }
  return name;
}

function subscriptionsFor(run: string, plan: BoundPlan): SignalSubscription[] {
  const subscriptions: SignalSubscription[] = [];
  const labels = new Set<string>();
  function include(id: string, endpoint: BoundEndpoint): void {
    if (endpoint.signals === undefined || endpoint.signals.length === 0) {
      return;
    }
    const signals = endpoint.signals.map((rule) => {
      if (rule.issuer !== endpoint.template.id || labels.has(rule.label)) {
        throw new Error("Unbound issuer or duplicate binding channel");
      }
      labels.add(rule.label);
      return { ...rule, issuer: id };
    });
    subscriptions.push(
      bindSignals({ run, subscriber: subscriberId(id), revision: 1, retention: RETENTION, signals }),
    );
  }
  if (plan.endpoint) {
    include(plan.endpoint.template.id, plan.endpoint);
  }
  for (const cap of plan.caps ?? []) {
    if (cap.endpoint) {
      include(cap.id, cap.endpoint);
    }
  }
  return subscriptions;
}

export { type BoundPlan, subscriptionsFor };
