interface Binding {
  readonly environmentId: string;
  readonly leaseId: string;
  readonly generation: `seat_${number}`;
  readonly fence: number;
}

type EndReason = "released" | "expired" | "interrupted" | "revoked" | "replaced" | "restart";

interface Available {
  readonly environmentId: string;
  readonly fence: number;
  readonly state: "available";
}

type Admission = Binding & {
  readonly episodeId: string;
  readonly runId: string;
  readonly expiresAtMs: number;
};

type Active = Admission & { readonly state: "leased"; readonly endReason: null };
type Quarantine = Admission & { readonly state: "quarantined"; readonly endReason: EndReason };
type Environment = Available | Active | Quarantine;

export type { Active, Binding, EndReason, Environment, Quarantine };
