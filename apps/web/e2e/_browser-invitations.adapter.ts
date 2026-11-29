export interface Invitations {
  readonly control: string;
  readonly controlPeer?: string;
  readonly watch: string;
  readonly seat: string;
}

export function readInvitations(input: unknown): Invitations {
  if (
    typeof input !== "object" ||
    input === null ||
    !("control" in input) ||
    typeof input.control !== "string" ||
    !("watch" in input) ||
    typeof input.watch !== "string" ||
    !("seat" in input) ||
    typeof input.seat !== "string"
  ) {
    throw new Error("SEATD_WEB_TEST_INVITATIONS must name control, watch and seat strings");
  }
  const invitations = { control: input.control, watch: input.watch, seat: input.seat };
  if ("controlPeer" in input && typeof input.controlPeer === "string") {
    return { ...invitations, controlPeer: input.controlPeer };
  }
  return invitations;
}
