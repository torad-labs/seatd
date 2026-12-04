/** The launcher asks at the replacement's position in stdin. Only a selection may interrupt a lone active turn. */
const TRANSLATOR_DRAIN = "seatd_drain_before_replace";
type Boundary = "drained" | "interruptible" | "unconfirmed";

function drainRequest(id: string, canInterrupt: boolean): Uint8Array {
  let option = "";
  if (canInterrupt) {
    option = ',"canInterrupt":true';
  }
  return new TextEncoder().encode(
    `{"type":"control_request","request_id":"${id}","request":{"subtype":"${TRANSLATOR_DRAIN}"${option}}}\n`,
  );
}

function boundaryOf(line: string): Boundary {
  const { response } = JSON.parse(line);
  if (response?.subtype === "success") {
    if (response.response?.drained === true) {
      return "drained";
    }
    if (response.response?.interruptible === true) {
      return "interruptible";
    }
  }
  return "unconfirmed";
}

export type { Boundary };
export { boundaryOf, drainRequest, TRANSLATOR_DRAIN };
