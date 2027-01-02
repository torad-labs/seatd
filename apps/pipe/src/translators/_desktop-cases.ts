/** Deterministic, synthetic values for the production Desktop wire definitions. No credentials or external targets. */
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { samples, session, stamp, uuid } from "./_desktop-samples.ts";

import { outgoing } from "./desktop-requests.policy.ts";
import type { Call, UserInput } from "./desktop-wire.policy.ts";
import { known } from "./desktop-wire.policy.ts";

const FIRST_REQUEST = 100;

interface Sample {
  name: string;
  payload: JsonRecord;
  id: string;
  type?: string;
}
function isCall(value: Sample): value is Call {
  return (
    value.type === "control_request" && known(outgoing, value.name) && value.payload === samples[value.name]
  );
}

function requests(): Call[] {
  return Object.keys(outgoing).map((name, i) => {
    if (!(known(outgoing, name) && Object.hasOwn(samples, name))) {
      throw new Error("missing control case");
    }
    const value: Sample = {
      type: "control_request",
      name,
      payload: samples[name],
      id: uuid(i + FIRST_REQUEST),
    };
    if (!isCall(value)) {
      throw new Error("Unmatched case");
    }
    return value;
  });
}

function user(id: string, text: string, priority?: UserInput["priority"]): UserInput {
  return {
    type: "user",
    id,
    session,
    content: [{ type: "text", text }],
    timestamp: stamp,
    ...(priority !== undefined && { priority }),
  };
}

export { requests, user };
