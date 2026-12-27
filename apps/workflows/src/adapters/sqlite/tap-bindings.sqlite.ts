import type { Endpoint } from "@seatd/program/reactions";
import type { Admission } from "../../run/reactions.types.ts";
import { attestations, type TapProfile } from "./tap-fields.sqlite.ts";

const GRANT_PREFIX = "binding-";
const retention = 4096;
const MAX_IDENTIFIER = 128;
const fields = [
  "input.kind",
  "operation",
  "action",
  "event",
  "issuer",
  "suite",
  "code",
  "subject",
  "version",
  "split",
  "operation.decision",
  ...attestations,
].toSorted();

function bindingGrant(id: string, endpoint: Endpoint): TapProfile | undefined {
  if (endpoint.signals === undefined || endpoint.signals.length === 0) {
    return;
  }
  let subscriber = GRANT_PREFIX + id;
  if (subscriber.length > MAX_IDENTIFIER) {
    subscriber = `${GRANT_PREFIX}:${Bun.CryptoHasher.hash("sha256", id, "hex")}`;
  }
  const channels = endpoint.signals.map(({ on, suite, credit }) => ({
    issuer: id,
    event: on,
    suite,
    ...(credit.policy === "transfer@1" && { transfer: true as const }),
  }));
  let selected = fields;
  if (channels.some((channel) => channel.transfer === true)) {
    selected = [...fields, "receipt.fields.comparison"].toSorted();
  }
  return {
    id: subscriber,
    revision: 1,
    reader: "host",
    fields: selected,
    retention,
    channels,
  };
}

// Only the independently pinned admission can create a grant. Profiles carry
// neither a reader role nor field paths: they cannot delegate host access.
function bindingGrants(admission: Admission): TapProfile[] {
  const grants: TapProfile[] = [];
  const { endpoint, caps } = admission.plan;
  if (endpoint) {
    const grant = bindingGrant(endpoint.template.id, endpoint);
    if (grant) {
      grants.push(grant);
    }
  }
  for (const cap of caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      const grant = bindingGrant(cap.id, cap.endpoint);
      if (grant) {
        grants.push(grant);
      }
    }
  }
  return grants;
}

export { bindingGrants, GRANT_PREFIX };
