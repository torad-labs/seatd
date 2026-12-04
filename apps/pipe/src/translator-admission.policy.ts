/** Precedes exactly one user line in the same serialized stdin write; carries no copy of the message. */
const IDENTIFY_INPUT = "seatd_identify_input";

function identificationRequest(id: string): Uint8Array {
  return new TextEncoder().encode(`{"type":"${IDENTIFY_INPUT}","id":"${id}"}\n`);
}

function admittedUuid(line: string): string | undefined {
  const { response } = JSON.parse(line);
  const uuid = response?.response?.uuid;
  if (response?.subtype === "success" && typeof uuid === "string") {
    return uuid;
  }
  return undefined;
}

export { admittedUuid, IDENTIFY_INPUT, identificationRequest };
