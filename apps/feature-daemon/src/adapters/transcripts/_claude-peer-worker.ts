const KEEP_ALIVE_MS = 1000;
setInterval(() => {
  // A helper whose creation changes topology without changing its parent's registration.
}, KEEP_ALIVE_MS);
await Bun.stdout.write("ready\n");

export {};
