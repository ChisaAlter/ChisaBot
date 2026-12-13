/**
 * 形式化状态机与属性测试：网关单调角色版本同步（`server/src/auth/gateway-role-sync.ts`）
 *
 * 1. BFS 穷举模型检验：验证 `role_version` 单调不减、已版本化状态不回退为未版本化、
 *    停用账号（`role === null`）永不被旧版本或同版本签名请求复活、同版本角色冲突恒拒；
 * 2. `fast-check` 属性测试：直接驱动生产 `createGatewayRoleVersionCoordinator`，验证随机
 *    交错与并发 `Promise.all` 批次下的版本单调性与最终一致性。
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  assertModelHolds,
  type ModelTransition,
  type StateModel,
} from "../../shared/verification/model-checker";
import {
  createGatewayRoleVersionCoordinator,
  type GatewayRoleVersionEntry,
} from "../src/auth/gateway-role-sync";
import type { ChisaBotRole } from "../src/auth/roles";

type RoleValue = ChisaBotRole | null;

type RoleSyncModelState = {
  entry: GatewayRoleVersionEntry | null;
  maxVersionedVersion: number;
  everVersioned: boolean;
  monotonicViolation: boolean;
  revokedResurrectionViolation: boolean;
  conflictAcceptedViolation: boolean;
  steps: number;
};

const MAX_STEPS = 4;
const VERSIONS = [1, 2, 3] as const;
const ROLES: readonly RoleValue[] = ["admin", "user", null];
const SIGNED_ROLES: readonly ChisaBotRole[] = ["admin", "user"];

function applyAuthoritativeTransition(
  state: Readonly<RoleSyncModelState>,
  role: RoleValue,
  version: number | undefined,
): RoleSyncModelState {
  const prev = state.entry;
  const effectiveVersion =
    version ?? (prev?.versioned ? prev.version : (prev?.version ?? 0)) + 1;

  let nextEntry: GatewayRoleVersionEntry;
  let applied = false;

  if (prev?.versioned && effectiveVersion < prev.version) {
    nextEntry = prev;
  } else if (prev?.versioned && effectiveVersion === prev.version) {
    if (prev.role === role) {
      nextEntry = prev;
      applied = true;
    } else {
      nextEntry = prev;
    }
  } else {
    nextEntry = {
      version: effectiveVersion,
      versioned: version !== undefined || Boolean(prev?.versioned),
      role,
      syncedAt: state.steps + 1,
    };
    applied = true;
  }

  const monotonicViolation =
    state.monotonicViolation ||
    (state.everVersioned && nextEntry.version < state.maxVersionedVersion) ||
    (state.everVersioned && !nextEntry.versioned);
  const conflictAcceptedViolation =
    state.conflictAcceptedViolation ||
    Boolean(
      applied &&
        prev?.versioned &&
        effectiveVersion === prev.version &&
        prev.role !== role,
    );

  return {
    entry: nextEntry,
    maxVersionedVersion: nextEntry.versioned
      ? Math.max(state.maxVersionedVersion, nextEntry.version)
      : state.maxVersionedVersion,
    everVersioned: state.everVersioned || nextEntry.versioned,
    monotonicViolation,
    revokedResurrectionViolation: state.revokedResurrectionViolation,
    conflictAcceptedViolation,
    steps: state.steps + 1,
  };
}

function applySignedTransition(
  state: Readonly<RoleSyncModelState>,
  claimedRole: ChisaBotRole,
  version: number | undefined,
): RoleSyncModelState {
  const prev = state.entry;
  let nextEntry = prev;
  let returnedRole: RoleValue = claimedRole;

  if (prev) {
    const isStaleVersion =
      version !== undefined && prev.versioned && version < prev.version;
    const isUnversionedBlocked = version === undefined && prev.versioned;
    const isStaleLegacy = version === undefined && !prev.versioned;
    if (isStaleVersion || isUnversionedBlocked || isStaleLegacy) {
      returnedRole = prev.role;
    } else if (prev.versioned && version === prev.version) {
      returnedRole = prev.role;
    } else if (version !== undefined) {
      nextEntry = {
        version,
        versioned: true,
        role: claimedRole,
        syncedAt: state.steps + 1,
      };
    } else {
      nextEntry = {
        ...prev,
        role: claimedRole,
        syncedAt: state.steps + 1,
      };
    }
  } else if (version !== undefined) {
    nextEntry = {
      version,
      versioned: true,
      role: claimedRole,
      syncedAt: state.steps + 1,
    };
  }

  const wasRevokedAndStaleOrSame =
    prev !== null &&
    prev.role === null &&
    prev.versioned &&
    (version === undefined || version <= prev.version);
  const revokedResurrectionViolation =
    state.revokedResurrectionViolation ||
    (wasRevokedAndStaleOrSame && returnedRole !== null);
  const monotonicViolation =
    state.monotonicViolation ||
    (state.everVersioned &&
      nextEntry !== null &&
      nextEntry.version < state.maxVersionedVersion) ||
    (state.everVersioned && nextEntry !== null && !nextEntry.versioned);

  return {
    entry: nextEntry,
    maxVersionedVersion:
      nextEntry?.versioned
        ? Math.max(state.maxVersionedVersion, nextEntry.version)
        : state.maxVersionedVersion,
    everVersioned: state.everVersioned || Boolean(nextEntry?.versioned),
    monotonicViolation,
    revokedResurrectionViolation,
    conflictAcceptedViolation: state.conflictAcceptedViolation,
    steps: state.steps + 1,
  };
}

function buildRoleSyncTransitions(): ModelTransition<RoleSyncModelState>[] {
  const transitions: ModelTransition<RoleSyncModelState>[] = [];

  for (const role of ROLES) {
    for (const version of [undefined, ...VERSIONS]) {
      transitions.push({
        name: `sync(${String(role)},v=${String(version)})`,
        guard: (s) => s.steps < MAX_STEPS,
        apply: (s) => applyAuthoritativeTransition(s, role, version),
      });
    }
  }

  for (const role of SIGNED_ROLES) {
    for (const version of [undefined, ...VERSIONS]) {
      transitions.push({
        name: `signed(${role},v=${String(version)})`,
        guard: (s) => s.steps < MAX_STEPS,
        apply: (s) => applySignedTransition(s, role, version),
      });
    }
  }

  return transitions;
}

describe("formal/gateway-role-sync", () => {
  test("BFS exhaustive verification proves monotonic role_version and revocation safety", () => {
    const model: StateModel<RoleSyncModelState> = {
      name: "gateway-role-version-sync",
      initial: () => ({
        entry: null,
        maxVersionedVersion: 0,
        everVersioned: false,
        monotonicViolation: false,
        revokedResurrectionViolation: false,
        conflictAcceptedViolation: false,
        steps: 0,
      }),
      canonicalize: (s) =>
        [
          s.entry
            ? `${s.entry.version}:${s.entry.versioned ? 1 : 0}:${String(s.entry.role)}`
            : "none",
          s.maxVersionedVersion,
          s.everVersioned ? 1 : 0,
          s.steps,
        ].join("|"),
      transitions: buildRoleSyncTransitions(),
      isTerminal: (s) => s.steps >= MAX_STEPS,
      invariants: [
        {
          name: "monotonic-version-and-versioned-flag",
          check: (s) => !s.monotonicViolation,
        },
        {
          name: "no-revoked-user-resurrection",
          check: (s) => !s.revokedResurrectionViolation,
        },
        {
          name: "reject-same-version-role-conflict",
          check: (s) => !s.conflictAcceptedViolation,
        },
      ],
    };

    const result = assertModelHolds(model, { maxStates: 40_000 });
    expect(result.ok).toBe(true);
    expect(result.exploredStates).toBeGreaterThan(50);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check property: production coordinator converges monotonically under arbitrary interleavings", async () => {
    type Op =
      | { kind: "sync"; role: RoleValue; version?: number }
      | { kind: "signed"; role: ChisaBotRole; version?: number; issuedAt: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("sync" as const),
        role: fc.constantFrom<RoleValue>("admin", "user", null),
        version: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
      }),
      fc.record({
        kind: fc.constant("signed" as const),
        role: fc.constantFrom<ChisaBotRole>("admin", "user"),
        version: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
        issuedAt: fc.integer({ min: 1, max: 500 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 35 }), async (ops) => {
        let clock = 100;
        const observed: { persistedRole: RoleValue } = { persistedRole: null };
        const coordinator = createGatewayRoleVersionCoordinator({
          now: () => {
            clock += 10;
            return clock;
          },
          async onSyncRole(_userId, role) {
            observed.persistedRole = role;
          },
          async onProvisionUser(actor) {
            observed.persistedRole = actor.role;
          },
        });

        const userId = "fc-user-1";
        let maxVersion = 0;
        let everVersioned = false;

        for (const op of ops) {
          const before = coordinator.getVersion(userId);
          if (op.kind === "sync") {
            const res = await coordinator.applyAuthoritativeSync(
              userId,
              op.role,
              op.version,
            );
            const after = coordinator.getVersion(userId);
            expect(after).toBeDefined();
            if (!after) continue;

            // Monotonic version invariant once versioned
            if (everVersioned) {
              expect(after.versioned).toBe(true);
              expect(after.version).toBeGreaterThanOrEqual(maxVersion);
            }
            expect(res.currentVersion).toBe(after.version);
            // Same-version conflicting role must never be applied
            if (
              before?.versioned &&
              op.version !== undefined &&
              op.version === before.version &&
              op.role !== before.role
            ) {
              expect(res.applied).toBe(false);
              expect(after.role).toBe(before.role);
            }
            // Stale version must never be applied
            if (
              before?.versioned &&
              op.version !== undefined &&
              op.version < before.version
            ) {
              expect(res.applied).toBe(false);
              expect(after.version).toBe(before.version);
              expect(after.role).toBe(before.role);
            }

            if (after.versioned) {
              maxVersion = Math.max(maxVersion, after.version);
              everVersioned = true;
            }
            expect(observed.persistedRole).toBe(after.role);
          } else {
            const effective = await coordinator.applySignedRequest(
              {
                id: userId,
                email: `${userId}@accounts.chisabot.local`,
                name: "FC User",
                role: op.role,
              },
              {
                ...(op.version !== undefined ? { version: op.version } : {}),
                issuedAt: op.issuedAt,
              },
            );
            const after = coordinator.getVersion(userId);
            if (after) {
              if (everVersioned) {
                expect(after.versioned).toBe(true);
                expect(after.version).toBeGreaterThanOrEqual(maxVersion);
              }
              if (after.versioned) {
                maxVersion = Math.max(maxVersion, after.version);
                everVersioned = true;
              }
            }
            // Revoked user cannot be resurrected by stale, unversioned, or same-version signed request
            if (
              before?.versioned &&
              before.role === null &&
              (op.version === undefined || op.version <= before.version)
            ) {
              expect(effective).toBeNull();
              expect(observed.persistedRole).toBeNull();
            }
            if (effective === null) {
              expect(after?.role).toBeNull();
            } else {
              expect(observed.persistedRole).toBe(effective.role);
            }
          }
        }
      }),
      { numRuns: 100 },
    );
  });

  test("fast-check property: concurrent Promise.all sync bursts converge to the highest version", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            role: fc.constantFrom<RoleValue>("admin", "user", null),
            version: fc.integer({ min: 1, max: 20 }),
          }),
          { minLength: 2, maxLength: 15 },
        ),
        async (updates) => {
          const coordinator = createGatewayRoleVersionCoordinator({
            now: () => 1_000,
            async onSyncRole() {
              await Promise.resolve();
            },
            async onProvisionUser() {
              await Promise.resolve();
            },
          });

          const userId = "fc-concurrent-user";
          await Promise.all(
            updates.map((u) =>
              coordinator.applyAuthoritativeSync(userId, u.role, u.version),
            ),
          );

          const highestVersion = Math.max(...updates.map((u) => u.version));
          const finalEntry = coordinator.getVersion(userId);
          expect(finalEntry?.version).toBe(highestVersion);
          const allowedRolesForHighest = new Set(
            updates
              .filter((u) => u.version === highestVersion)
              .map((u) => u.role),
          );
          expect(allowedRolesForHighest.has(finalEntry?.role ?? null)).toBe(
            true,
          );
        },
      ),
      { numRuns: 80 },
    );
  });
});
