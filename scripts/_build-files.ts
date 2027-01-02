/** Every applet installed as a relative symlink to the multi-call seatd. */
export const APPLETS = [
  "seat",
  "seatd-attach",
  "seatd-daemon",
  "seatd-holder",
  "seatd-pipe",
  "seatd-send",
  "seatd-web",
  "seatd-workflows",
];

/** The recorder the pipe shows windows with, in a Mac's build alone. */
export function recordersOf(platform: string): string[] {
  if (platform === "darwin") {
    return ["seatd-window"];
  }
  return [];
}

/** Service files copied from the full build on each platform. */
export function serviceFilesOf(platform: string): string[] {
  const services = ["seatd", "seatd-holder", "seatd-web"];
  if (platform === "darwin") {
    return services.map((service) => `ai.torad.${service}.plist`);
  }
  return [...services, "seatd-agy-mirror"].map((service) => `${service}.service`);
}
