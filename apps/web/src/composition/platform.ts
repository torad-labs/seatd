import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { darwinPeerInspector } from "@seatd/host/darwin/socket-peer.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { linuxPeerInspector } from "@seatd/host/linux/socket-peer.adapter";
import type { InspectPeer } from "@seatd/host/socket-peer.port";

export function controlInspector(): InspectPeer {
  if (process.platform === "darwin") {
    return darwinPeerInspector(createDarwinProcessFacts());
  }
  return linuxPeerInspector(createLinuxProcessFacts());
}
