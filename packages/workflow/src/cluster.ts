import {
  cluster as programCluster,
  computeDrainOrder as programComputeDrainOrder,
} from "@seatd/program/cluster";

const cluster: typeof programCluster = programCluster;
const computeDrainOrder: typeof programComputeDrainOrder = programComputeDrainOrder;

export type { ClusterOptions } from "@seatd/program/cluster";
export { cluster, computeDrainOrder };
