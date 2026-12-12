import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  deliver,
  includeAccepted,
  prepareSubmission,
} from "../../android/nsh/src/delivery";
import { assertModelHolds } from "../../shared/verification/model-checker";

type State = {
  stage: "posting" | "unknown" | "absent" | "accepted" | "rejected";
  committed: boolean;
  edited: boolean;
  history: number;
  cleared: boolean;
};

test("native admission: a lost reply cannot promote a message or authorize a fresh ID", () => {
  const submission = prepareSubmission("bot", "thread", [], "first", 1);
  const result = assertModelHolds<State>({
    name: "native admission and lookup",
    initial: () => ({ stage: "posting", committed: false, edited: false, history: 0, cleared: false }),
    canonicalize: (s) => JSON.stringify(s),
    isTerminal: (s) => s.stage === "accepted" || s.stage === "rejected",
    transitions: [
      {
        name: "edit while pending",
        guard: (s) => !s.edited && s.stage !== "accepted" && s.stage !== "rejected",
        apply: (s) => ({ ...s, edited: true }),
      },
      {
        name: "server admitted original",
        guard: (s) => !s.committed && s.stage !== "rejected",
        apply: (s) => ({ ...s, committed: true }),
      },
      {
        name: "transport interrupted",
        guard: (s) => s.stage === "posting",
        apply: (s) => ({ ...s, stage: "unknown" }),
      },
      {
        name: "not yet on server",
        guard: (s) => !s.committed && s.stage === "unknown",
        apply: (s) => ({ ...s, stage: "absent" }),
      },
      {
        name: "retry unchanged command after second lookup",
        guard: (s) => !s.committed && s.stage === "absent",
        apply: (s) => ({ ...s, stage: "posting" }),
      },
      {
        name: "explicit rejection",
        guard: (s) => !s.committed && s.stage === "posting",
        apply: (s) => ({ ...s, stage: "rejected" }),
      },
      {
        name: "receipt or reconciliation",
        guard: (s) => s.committed && s.stage !== "accepted",
        apply: (s) => ({ ...s, stage: "accepted", history: includeAccepted([], submission.user).length, cleared: !s.edited }),
      },
    ],
    invariants: [
      { name: "accepted history only", check: (s) => s.history === Number(s.stage === "accepted" && s.committed) },
      { name: "pending and edited drafts survive", check: (s) => !s.cleared || (s.committed && !s.edited && s.stage === "accepted") },
    ],
  });
  expect(result.deadTransitions).toEqual([]);
});

test("the real native transport checks before retry and never changes the outgoing command", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.string({ minLength: 1 }), async (landed, text) => {
    const submission = prepareSubmission("bot", "thread", [], text, 3);
    const posted: string[] = [];
    const id = submission.user.id;
    let committed = false;
    const request = async (path: string, init: RequestInit) => {
      if (init.method === "POST") {
        posted.push(String(init.body));
        committed = landed || posted.length > 1;
        if (posted.length === 1) throw new Error("connection lost");
      } else {
        expect(path.endsWith(`/commands/${id}`)).toBe(true);
        if (!committed) return new Response(null, { status: 404 });
      }
      return Response.json({ accepted: true, commandId: id, runId: "run" });
    };
    const { signal } = new AbortController();
    const delivered = await deliver(submission, "send", request, signal);
    expect(delivered.kind).toBe(landed ? "accepted" : "notFound");
    expect((await deliver(submission, "retry", request, signal)).kind).toBe("accepted");
    expect(posted.length).toBe(landed ? 1 : 2);
    expect(new Set(posted)).toEqual(new Set([submission.body]));
    expect(includeAccepted([submission.user], submission.user)).toHaveLength(1);
  }));
});

test("a refusal, an unknown receipt and an offline lookup do not become accepted history", async () => {
  const submission = prepareSubmission("bot", "thread", [], "rejected", 1);
  const { signal } = new AbortController();
  const refused = await deliver(submission, "send", async () => Response.json({error:"拒收"}, {status:422}), signal);
  expect(refused).toEqual({kind:"rejected",message:"拒收"});
  for (const mode of ["check", "retry"] as const) {
    const response = await deliver(submission, mode, async (_,init) => {
      expect(init.method).toBeUndefined();
      return Response.json({accepted:true,commandId:"other",runId:"run"});
    },signal);
    expect(response.kind).toBe("unknown");
  }
});
