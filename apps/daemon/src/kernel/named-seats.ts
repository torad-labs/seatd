/**
 * Why the seats a reading verb names were refused: a name that is no seat name, or one no seat the daemon lists
 * has. Usage and the activity history both answer it, and each block's verbs file answers it with the protocol's
 * shared refusals, so a caller hears the same words as from every other verb that names a seat.
 */
type NamedSeatsFailure =
  | { readonly kind: "invalidName"; readonly name: string }
  | { readonly kind: "unknownSeat"; readonly seat: string };

export type { NamedSeatsFailure };
