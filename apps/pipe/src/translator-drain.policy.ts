/** A private launcher request. Only a translator that has finished its admitted actions can give this receipt. */
const TRANSLATOR_DRAIN = "seatd_drain_before_replace";

function drainRequest(id: string): Uint8Array {
  return new TextEncoder().encode(
    `{"type":"control_request","request_id":"${id}","request":{"subtype":"${TRANSLATOR_DRAIN}"}}\n`,
  );
}

function isDrainReceipt(line: string): boolean {
  const { response } = JSON.parse(line);
  return response?.subtype === "success" && response.response?.drained === true;
}

export { drainRequest, isDrainReceipt, TRANSLATOR_DRAIN };
