# One lamp, two questions

The lamp starts dark. `lamp.ts` asks for a measurement without deciding what it means.
`direct.ts` requires light, so the reading fails its release check. `wrapped.ts`
only needs a reading: it succeeds without changing the measurement. `nested.ts` puts
the wrapped meter inside a host that again requires light. Only local names change;
all three use the same `inspect` request and `measured` result.

## Build and simulate

From the repository root with the matching CLI, build the direct entry without any
optional modules. Supply the actual Gym source by exact name for the other two.
Build evaluates trusted TypeScript; only the plans and objective are needed to replay.

```sh
src=examples/workflows/portable
out=$(mktemp -d)
bun -e 'const result = await Bun.build({ entrypoints: ["packages/gym/src/gym.ts"], target: "browser", external: ["@seatd/program", "@seatd/program/*"] }); if (!result.success) throw new AggregateError(result.logs); console.log(JSON.stringify([{ name: "@seatd/gym", source: await result.outputs[0].text(), abi: 1 }]))' > "$out/modules.json"
seatd build "$src/direct.ts" --objective "$src/inspection.json" -o "$out/direct.plan"
for host in wrapped nested; do
  seatd build "$src/$host.ts" --objective "$src/inspection.json" \
    --modules "$out/modules.json" --map "$out/$host.map" -o "$out/$host.plan"
done
echo '{"subject":"desk","reports":[{"application":"sample","outcome":"measured","fields":{"lit":false}}]}' > "$out/dark.json"
for host in direct wrapped nested; do
  seatd test "$out/$host.plan" "$out/dark.json" > "$out/$host.history"
  seatd replay "$out/$host.plan" "$out/$host.history"
done
```

## Managed execution

The [portable end-to-end fixture](../../../apps/workflows/e2e/portable.e2e.test.ts)
runs the three hosts and two switch trials using a disposable private daemon. From
a configured development checkout, include it in the changed-file check:

```sh
bun run check:changed apps/workflows/e2e/portable.e2e.test.ts
```

`trials.ts` constructs matching one-slot manifests. `interactive.ts` sends a reset
and two steps; `native.ts` asks for one complete episode. The logical template
in the recipe is not an installed executable. The [host helper](../../../apps/workflows/e2e/_portable.ts)
places `world.ts` with local absolute paths in the independent
objective before compilation. It submits the resulting plan and manifest over the
daemon socket, stops the writer and replays the SQLite history. Both paths must
finish with observation version 2 and the same dark lamp. The built-in JSON lines driver handles framing; the world owns the switch, epoch and readings.
