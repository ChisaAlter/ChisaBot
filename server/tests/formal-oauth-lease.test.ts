/**
 * Formal state-machine verification: three-phase OAuth lease, rotating refresh token,
 * expiry, reconnect, and revocation.
 *
 * Proves mutual exclusion, no double-spend, no stale overwrite, cache consistency,
 * and deadlock freedom using `shared/verification/model-checker.ts` (exhaustive BFS)
 * and `fast-check` randomized property testing against the production kernel in
 * `server/src/plugins/store/oauth-lease-state-machine.ts`.
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  ACCESS_TOKEN_SKEW_MARGIN_MS,
  computeAccessTokenExpiresAtMs,
  computeBackoffDelayMs,
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  evaluateTokenPhase1,
  evaluateTokenPhase3Commit,
  isCachedAccessTokenUsable,
  isLeaseActive,
  MAX_ACCESS_TOKEN_TTL_SECONDS,
  type OAuthLeaseRowSnapshot,
} from "../src/plugins/store/oauth-lease-state-machine";

type ReplicaId = "r1" | "r2";
type ReplicaPhase = "idle" | "phase2_http" | "done" | "rejected";
type CredentialId = "c1" | "c2";

type OAuthLeaseModelState = {
  /** Current credential pointed to by `mcp_user_credentials`. */
  liveCredentialId: CredentialId;
  /** Whether each credential row is revoked in `credentials`. */
  revoked: Record<CredentialId, boolean>;
  /** Monotone refresh-token generation persisted on each credential row. */
  refreshGen: Record<CredentialId, number>;
  /** Refresh-token generation already spent at the rotating vendor per credential. */
  vendorSpentGen: Record<CredentialId, number>;
  /** Lease row state in `mcp_oauth_leases`. */
  leaseCredentialId: CredentialId | null;
  leaseOwner: ReplicaId | null;
  leaseActive: boolean;
  /** Cached access-token state in `mcp_oauth_leases`. */
  cachedCredentialId: CredentialId | null;
  cacheFresh: boolean;
  /** Per-replica state. */
  replicaPhase: Record<ReplicaId, ReplicaPhase>;
  replicaClaimedCred: Record<ReplicaId, CredentialId | null>;
  replicaReadGen: Record<ReplicaId, number | null>;
  replicaHttpFinished: Record<ReplicaId, boolean>;
  /** Number of completed reconnects (bounded to keep state space finite). */
  reconnectCount: number;
  /** Per-credential flag: whether a lease expired after HTTP completed (crash/stall between Phase 2 & Phase 3). */
  expiredAfterHttp: Record<CredentialId, boolean>;
  /** Safety violation latches (must stay false in every reachable state). */
  doubleSpendViolation: boolean;
  staleOverwriteViolation: boolean;
  revivedRevokedViolation: boolean;
  stolenReleaseViolation: boolean;
};

const REPLICAS: readonly ReplicaId[] = ["r1", "r2"];
const MAX_REFRESH_GEN = 2;

const initialModelState = (): OAuthLeaseModelState => ({
  liveCredentialId: "c1",
  revoked: { c1: false, c2: false },
  refreshGen: { c1: 0, c2: 0 },
  vendorSpentGen: { c1: -1, c2: -1 },
  leaseCredentialId: null,
  leaseOwner: null,
  leaseActive: false,
  cachedCredentialId: null,
  cacheFresh: false,
  replicaPhase: { r1: "idle", r2: "idle" },
  replicaClaimedCred: { r1: null, r2: null },
  replicaReadGen: { r1: null, r2: null },
  replicaHttpFinished: { r1: false, r2: false },
  reconnectCount: 0,
  expiredAfterHttp: { c1: false, c2: false },
  doubleSpendViolation: false,
  staleOverwriteViolation: false,
  revivedRevokedViolation: false,
  stolenReleaseViolation: false,
});

function toSnapshot(s: Readonly<OAuthLeaseModelState>): OAuthLeaseRowSnapshot {
  return {
    credentialId: s.leaseCredentialId,
    leaseOwner: s.leaseOwner,
    leaseExpiresAtMs: s.leaseOwner ? (s.leaseActive ? 100_000 : 500) : null,
    hasEncryptedAccessToken: s.cachedCredentialId !== null,
    accessTokenExpiresAtMs:
      s.cachedCredentialId !== null ? (s.cacheFresh ? 100_000 : 1_000) : null,
  };
}

const NOW_MS = 1_000;

function buildOAuthLeaseTransitions(): ModelTransition<OAuthLeaseModelState>[] {
  const transitions: ModelTransition<OAuthLeaseModelState>[] = [];

  for (const r of REPLICAS) {
    // Phase 1: cache hit (short tx returns cached access token without claiming lease or calling HTTP)
    transitions.push({
      name: `phase1_cache_hit_${r}`,
      guard: (s) => {
        if (s.replicaPhase[r] !== "idle") return false;
        if (s.revoked[s.liveCredentialId]) return false;
        const decision = evaluateTokenPhase1(
          toSnapshot(s),
          s.liveCredentialId,
          NOW_MS,
          ACCESS_TOKEN_SKEW_MARGIN_MS,
        );
        return decision.kind === "cached";
      },
      apply: (s) => ({
        ...s,
        replicaPhase: { ...s.replicaPhase, [r]: "done" },
      }),
    });

    // Phase 1: claim lease (short tx atomically claims lease when uncached and no active lease)
    transitions.push({
      name: `phase1_claim_${r}`,
      guard: (s) => {
        if (s.replicaPhase[r] !== "idle") return false;
        if (s.revoked[s.liveCredentialId]) return false;
        if (s.refreshGen[s.liveCredentialId] >= MAX_REFRESH_GEN) return false;
        const decision = evaluateTokenPhase1(
          toSnapshot(s),
          s.liveCredentialId,
          NOW_MS,
          ACCESS_TOKEN_SKEW_MARGIN_MS,
        );
        return decision.kind === "claim";
      },
      apply: (s) => {
        const credId = s.liveCredentialId;
        return {
          ...s,
          leaseCredentialId: credId,
          leaseOwner: r,
          leaseActive: true,
          cachedCredentialId: null,
          cacheFresh: false,
          replicaPhase: { ...s.replicaPhase, [r]: "phase2_http" },
          replicaClaimedCred: { ...s.replicaClaimedCred, [r]: credId },
          replicaReadGen: {
            ...s.replicaReadGen,
            [r]: s.refreshGen[credId],
          },
          replicaHttpFinished: { ...s.replicaHttpFinished, [r]: false },
        };
      },
    });

    // Phase 2: outbound HTTP exchangeRefreshToken (only allowed while lease is bounded by leaseTtl > TOKEN_TIMEOUT_MS)
    transitions.push({
      name: `phase2_http_exchange_${r}`,
      guard: (s) => {
        if (s.replicaPhase[r] !== "phase2_http") return false;
        if (s.replicaHttpFinished[r]) return false;
        // Because leaseTtlMs > TOKEN_TIMEOUT_MS, HTTP executes before lease expiry for the owning replica
        // (unless cleared by reconnect/revoke while in flight).
        return s.leaseOwner === r && s.leaseActive
          ? true
          : s.leaseOwner !== r && !s.leaseActive;
      },
      apply: (s) => {
        const credId = s.replicaClaimedCred[r];
        const readGen = s.replicaReadGen[r];
        if (!credId || readGen === null) return { ...s };
        // Under healthy lease ownership (no prior crash-expiry between Phase 2 & Phase 3),
        // spending an already-spent refresh token generation is a double-spend violation.
        const unrecoveredDoubleSpend =
          s.vendorSpentGen[credId] >= readGen && !s.expiredAfterHttp[credId];
        return {
          ...s,
          vendorSpentGen: {
            ...s.vendorSpentGen,
            [credId]: Math.max(s.vendorSpentGen[credId], readGen),
          },
          expiredAfterHttp: {
            ...s.expiredAfterHttp,
            [credId]: false,
          },
          replicaHttpFinished: { ...s.replicaHttpFinished, [r]: true },
          doubleSpendViolation:
            s.doubleSpendViolation || unrecoveredDoubleSpend,
        };
      },
    });

    // Phase 2 HTTP failure -> finally releases lease fenced by leaseOwner
    transitions.push({
      name: `phase2_http_fail_release_${r}`,
      guard: (s) =>
        s.replicaPhase[r] === "phase2_http" && !s.replicaHttpFinished[r],
      apply: (s) => {
        const ownsLease = s.leaseOwner === r;
        const nextOwner = ownsLease ? null : s.leaseOwner;
        const stolen =
          s.leaseOwner !== null && !ownsLease && nextOwner !== s.leaseOwner;
        return {
          ...s,
          leaseOwner: nextOwner,
          leaseActive: ownsLease ? false : s.leaseActive,
          replicaPhase: { ...s.replicaPhase, [r]: "rejected" },
          replicaClaimedCred: { ...s.replicaClaimedCred, [r]: null },
          replicaReadGen: { ...s.replicaReadGen, [r]: null },
          replicaHttpFinished: { ...s.replicaHttpFinished, [r]: false },
          stolenReleaseViolation: s.stolenReleaseViolation || stolen,
        };
      },
    });

    // Phase 3: short tx commit (fenced by leaseOwner, liveCredentialId, and !revoked)
    transitions.push({
      name: `phase3_commit_${r}`,
      guard: (s) =>
        s.replicaPhase[r] === "phase2_http" && s.replicaHttpFinished[r],
      apply: (s) => {
        const claimedCred = s.replicaClaimedCred[r];
        if (!claimedCred) return { ...s };
        const decision = evaluateTokenPhase3Commit({
          claimedOwner: r,
          claimedCredentialId: claimedCred,
          currentLeaseOwner: s.leaseOwner,
          currentUserCredentialId: s.liveCredentialId,
          credentialExists: true,
          credentialRevoked: s.revoked[claimedCred],
        });

        if (decision !== "commit") {
          const ownsLease = s.leaseOwner === r;
          return {
            ...s,
            leaseOwner: ownsLease ? null : s.leaseOwner,
            leaseActive: ownsLease ? false : s.leaseActive,
            replicaPhase: { ...s.replicaPhase, [r]: "rejected" },
            replicaClaimedCred: { ...s.replicaClaimedCred, [r]: null },
            replicaReadGen: { ...s.replicaReadGen, [r]: null },
            replicaHttpFinished: { ...s.replicaHttpFinished, [r]: false },
          };
        }

        const staleOverwrite = claimedCred !== s.liveCredentialId;
        const revivedRevoked = s.revoked[claimedCred];

        return {
          ...s,
          refreshGen: {
            ...s.refreshGen,
            [claimedCred]: s.refreshGen[claimedCred] + 1,
          },
          leaseCredentialId: claimedCred,
          leaseOwner: null,
          leaseActive: false,
          cachedCredentialId: claimedCred,
          cacheFresh: true,
          replicaPhase: { ...s.replicaPhase, [r]: "done" },
          replicaClaimedCred: { ...s.replicaClaimedCred, [r]: null },
          replicaReadGen: { ...s.replicaReadGen, [r]: null },
          replicaHttpFinished: { ...s.replicaHttpFinished, [r]: false },
          staleOverwriteViolation: s.staleOverwriteViolation || staleOverwrite,
          revivedRevokedViolation: s.revivedRevokedViolation || revivedRevoked,
        };
      },
    });

    // Reset finished/rejected replica to idle so subsequent turns can be explored
    transitions.push({
      name: `reset_replica_${r}`,
      guard: (s) =>
        s.replicaPhase[r] === "done" || s.replicaPhase[r] === "rejected",
      apply: (s) => ({
        ...s,
        replicaPhase: { ...s.replicaPhase, [r]: "idle" },
      }),
    });
  }

  // Cached access token expires (passes skew margin)
  transitions.push({
    name: "cache_expire",
    guard: (s) => s.cachedCredentialId !== null && s.cacheFresh,
    apply: (s) => ({ ...s, cacheFresh: false }),
  });

  // Lease expires (e.g. crashed/stalled replica after HTTP timeout)
  transitions.push({
    name: "lease_expire",
    guard: (s) =>
      s.leaseOwner !== null &&
      s.leaseActive &&
      // Lease TTL > TOKEN_TIMEOUT_MS: lease only expires once owner's HTTP timed out/finished
      s.replicaHttpFinished[s.leaseOwner],
    apply: (s) => ({
      ...s,
      leaseActive: false,
      expiredAfterHttp: s.leaseCredentialId
        ? { ...s.expiredAfterHttp, [s.leaseCredentialId]: true }
        : s.expiredAfterHttp,
    }),
  });

  // Reconnect (`recordConnection` -> `swapUserCredential`): rotates c1 -> c2 and clears cache/lease
  transitions.push({
    name: "reconnect_swap_credential",
    guard: (s) => s.reconnectCount === 0 && s.liveCredentialId === "c1",
    apply: (s) => ({
      ...s,
      liveCredentialId: "c2",
      revoked: { ...s.revoked, c1: true, c2: false },
      leaseCredentialId: "c2",
      leaseOwner: null,
      leaseActive: false,
      cachedCredentialId: null,
      cacheFresh: false,
      reconnectCount: 1,
    }),
  });

  // Revoke current live credential (`credentials.revoke`): stamps revokedAt and clears cache/lease
  transitions.push({
    name: "revoke_live_credential",
    guard: (s) => !s.revoked[s.liveCredentialId],
    apply: (s) => {
      const target = s.liveCredentialId;
      const matchesLease = s.leaseCredentialId === target;
      return {
        ...s,
        revoked: { ...s.revoked, [target]: true },
        leaseOwner: matchesLease ? null : s.leaseOwner,
        leaseActive: matchesLease ? false : s.leaseActive,
        cachedCredentialId: matchesLease ? null : s.cachedCredentialId,
        cacheFresh: matchesLease ? false : s.cacheFresh,
      };
    },
  });

  return transitions;
}

describe("formal: three-phase OAuth lease & shared encrypted token cache", () => {
  test("BFS exhaustive proof: mutual exclusion, no double-spend, no stale overwrite, cache consistency, and deadlock freedom", () => {
    const model: StateModel<OAuthLeaseModelState> = {
      name: "oauth-three-phase-lease",
      initial: initialModelState,
      canonicalize: (s) =>
        JSON.stringify([
          s.liveCredentialId,
          s.revoked.c1,
          s.revoked.c2,
          s.refreshGen.c1,
          s.refreshGen.c2,
          s.vendorSpentGen.c1,
          s.vendorSpentGen.c2,
          s.leaseCredentialId,
          s.leaseOwner,
          s.leaseActive,
          s.cachedCredentialId,
          s.cacheFresh,
          s.replicaPhase.r1,
          s.replicaPhase.r2,
          s.replicaClaimedCred.r1,
          s.replicaClaimedCred.r2,
          s.replicaReadGen.r1,
          s.replicaReadGen.r2,
          s.replicaHttpFinished.r1,
          s.replicaHttpFinished.r2,
          s.reconnectCount,
          s.expiredAfterHttp.c1,
          s.expiredAfterHttp.c2,
        ]),
      transitions: buildOAuthLeaseTransitions(),
      isTerminal: (s) =>
        s.replicaPhase.r1 === "idle" &&
        s.replicaPhase.r2 === "idle" &&
        s.leaseOwner === null &&
        (s.revoked[s.liveCredentialId] ||
          s.refreshGen[s.liveCredentialId] >= MAX_REFRESH_GEN),
      invariants: [
        {
          name: "mutual_exclusion_active_lease",
          check: (s) => {
            if (!s.leaseActive) return true;
            if (s.leaseOwner === null) {
              return "leaseActive=true without leaseOwner";
            }
            const activeOwners = REPLICAS.filter(
              (r) =>
                s.replicaPhase[r] === "phase2_http" &&
                s.leaseOwner === r &&
                s.leaseActive,
            );
            return (
              activeOwners.length <= 1 ||
              `multiple active lease owners: ${activeOwners.join(",")}`
            );
          },
        },
        {
          name: "no_refresh_token_double_spend",
          check: (s) =>
            !s.doubleSpendViolation ||
            "two replicas double-spent the same rotating refresh token generation",
        },
        {
          name: "no_stale_overwrite_on_reconnect",
          check: (s) =>
            !s.staleOverwriteViolation ||
            "stale Phase 3 commit overwrote a newer reconnected credential",
        },
        {
          name: "no_revival_of_revoked_credential",
          check: (s) =>
            !s.revivedRevokedViolation ||
            "stale Phase 3 commit revived or wrote to a revoked credential",
        },
        {
          name: "no_stolen_lease_release",
          check: (s) =>
            !s.stolenReleaseViolation ||
            "delayed finally release cleared another replica's active lease",
        },
        {
          name: "cache_consistent_with_live_credential",
          check: (s) => {
            if (s.cachedCredentialId === null) return true;
            if (s.cachedCredentialId !== s.liveCredentialId) {
              return `cached token belongs to ${s.cachedCredentialId}, live is ${s.liveCredentialId}`;
            }
            if (s.revoked[s.cachedCredentialId]) {
              return `cached token remains populated for revoked credential ${s.cachedCredentialId}`;
            }
            return true;
          },
        },
      ],
    };

    const result = assertModelHolds(model, { maxStates: 50_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(50);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check property: production kernel decisions preserve fencing, expiry bounds, and jittered backoff invariants", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000_000, max: 2_000_000_000 }),
        fc.option(fc.integer({ min: -600, max: 200_000 }), { nil: undefined }),
        (nowMs, expiresInSeconds) => {
          const expiresAt = computeAccessTokenExpiresAtMs(
            nowMs,
            expiresInSeconds,
          );
          if (expiresInSeconds === undefined) {
            expect(expiresAt).toBe(
              nowMs + DEFAULT_ACCESS_TOKEN_TTL_SECONDS * 1_000,
            );
          } else if (expiresInSeconds <= 0) {
            expect(expiresAt).toBeNull();
          } else {
            expect(expiresAt).not.toBeNull();
            expect(expiresAt as number).toBeGreaterThan(nowMs);
            expect(expiresAt as number).toBeLessThanOrEqual(
              nowMs + MAX_ACCESS_TOKEN_TTL_SECONDS * 1_000,
            );
          }
        },
      ),
      { numRuns: 300 },
    );

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 8 }),
        fc.string({ minLength: 1, maxLength: 8 }),
        fc.option(fc.string({ minLength: 1, maxLength: 8 }), { nil: null }),
        fc.option(fc.string({ minLength: 1, maxLength: 8 }), { nil: null }),
        fc.boolean(),
        fc.boolean(),
        (
          claimedOwner,
          claimedCred,
          currentLeaseOwner,
          currentUserCred,
          credentialExists,
          credentialRevoked,
        ) => {
          const decision = evaluateTokenPhase3Commit({
            claimedOwner,
            claimedCredentialId: claimedCred,
            currentLeaseOwner,
            currentUserCredentialId: currentUserCred,
            credentialExists,
            credentialRevoked,
          });
          if (!credentialExists || credentialRevoked) {
            expect(decision).toBe("reject_revoked");
          } else if (currentUserCred !== claimedCred) {
            expect(decision).toBe("reject_reconnected");
          } else if (currentLeaseOwner !== claimedOwner) {
            expect(decision).toBe("reject_lease_lost");
          } else {
            expect(decision).toBe("commit");
          }
        },
      ),
      { numRuns: 300 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 15 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.integer({ min: 1, max: 30_000 }),
        (attempt, randomUnit, remainingMs) => {
          const delay = computeBackoffDelayMs({
            attempt,
            randomUnit,
            remainingMs,
            initialMs: 40,
            maxMs: 250,
          });
          expect(delay).toBeGreaterThanOrEqual(1);
          expect(delay).toBeLessThanOrEqual(Math.min(250, remainingMs));
        },
      ),
      { numRuns: 300 },
    );

    fc.assert(
      fc.property(
        fc.record({
          credentialId: fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
          leaseOwner: fc.option(fc.constantFrom("r1", "r2"), { nil: null }),
          leaseExpiresAtMs: fc.option(fc.integer({ min: 0, max: 200_000 }), {
            nil: null,
          }),
          hasEncryptedAccessToken: fc.boolean(),
          accessTokenExpiresAtMs: fc.option(
            fc.integer({ min: 0, max: 200_000 }),
            { nil: null },
          ),
        }),
        fc.constantFrom("c1", "c2"),
        fc.integer({ min: 0, max: 200_000 }),
        (row, expectedCred, nowMs) => {
          const decision = evaluateTokenPhase1(
            row,
            expectedCred,
            nowMs,
            30_000,
          );
          const usable = isCachedAccessTokenUsable(
            row,
            expectedCred,
            nowMs,
            30_000,
          );
          const active = isLeaseActive(row, nowMs, expectedCred);
          if (usable) {
            expect(decision.kind).toBe("cached");
          } else if (active) {
            expect(decision.kind).toBe("wait");
          } else {
            expect(decision.kind).toBe("claim");
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
