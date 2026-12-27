import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { type GroupWorld, groupContainmentContract } from "./group-containment.contract.ts";
import { createGroupContainmentMemory } from "./group-containment.memory.ts";

/** A scripted world over the memory groups: a placed scope is a name in a group, whose program is one task. */
function memoryWorld(): GroupWorld {
  const groups = createGroupContainmentMemory();
  let made = 0;
  return {
    groups,
    hasGroupCaps: true,
    group: (outer?: SeatGroup): SeatGroup => {
      made += 1;
      const raw = [outer, `g${made}`].filter((part) => part !== undefined).join("-");
      const parsed = parseSeatGroup(raw);
      if (!parsed.ok) {
        throw new Error(`the memory world made a name that is not a group's: ${raw}`);
      }
      return parsed.value;
    },
    place: (group: SeatGroup): Promise<string> => {
      made += 1;
      const scope = `seatd-spawn-group-${made}.scope`;
      groups.place(scope, group);
      groups.lay(scope, { tasks: 1 });
      return Promise.resolve(scope);
    },
    end: (): Promise<void> => Promise.resolve(),
  };
}

groupContainmentContract("the memory groups", memoryWorld);
