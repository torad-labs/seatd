import {
  compose as programCompose,
  effectPort as programEffectPort,
  fragment as programFragment,
} from "@seatd/program/fragments";

const compose: typeof programCompose = programCompose;
const effectPort: typeof programEffectPort = programEffectPort;
const fragment: typeof programFragment = programFragment;

export type { EffectPort, EventPort, Fragment } from "@seatd/program/fragments";
export { compose, effectPort, fragment };
