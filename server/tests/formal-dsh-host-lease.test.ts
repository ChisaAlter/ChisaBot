import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type StateModel,
} from "../../shared/verification/model-checker";

// Each POSIX Host has its own lock helper. A crash closes stdin, but the helper
// may still hold the kernel lock until it observes EOF and exits.
type Phase = "idle" | "running" | "draining";
type Hosts = [Phase, Phase];
const actions = ([0, 1] as const).flatMap((id) =>
  (["acquire", "crash", "exit"] as const).map((op) => ({
    op,
    name: op + id,
    guard: (hosts: Readonly<Hosts>) => {
      if (op === "acquire") return hosts.every((phase) => phase === "idle");
      if (op === "crash") return hosts[id] === "running";
      return hosts[id] !== "idle";
    },
    apply: (hosts: Readonly<Hosts>): Hosts => {
      const next: Hosts = [...hosts];
      next[id] =
        op === "acquire" ? "running" : op === "crash" ? "draining" : "idle";
      return next;
    },
  })),
);

const model: StateModel<Hosts> = {
  name: "DSH account Host lease",
  initial: () => ["idle", "idle"],
  canonicalize: (hosts) => hosts.join(","),
  transitions: actions,
  invariants: [
    {
      name: "no overlap with a live or draining helper",
      check: (hosts) => hosts.includes("idle"),
    },
  ],
};

test("a Host can reacquire after the prior helper exits, including after crashes", () => {
  expect(assertModelHolds(model).deadTransitions).toEqual([]);
  fc.assert(
    fc.property(fc.array(fc.constantFrom(...actions)), (trace) => {
      let hosts = model.initial();
      for (const action of trace) {
        if (action.guard(hosts)) hosts = action.apply(hosts);
      }
      for (const action of actions) {
        if (action.op === "exit" && action.guard(hosts))
          hosts = action.apply(hosts);
      }
      return actions.every(
        (action) => action.guard(hosts) === (action.op === "acquire"),
      );
    }),
  );
});
