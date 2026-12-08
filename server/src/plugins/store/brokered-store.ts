import { and, asc, eq, inArray } from "drizzle-orm";
import type { CredentialStore } from "../../credentials";
import type { Database } from "../../db/client";
import {
  composioConnections,
  credentials as credentialRows,
  mcpServers,
  mcpTools,
  mcpUserCredentials,
} from "../../db/schema";
import {
  BrokerRefusalError,
  BrokerUnconfiguredError,
  type ComposioBroker,
  type Decides,
  isFieldScheme,
  type SchemeKind,
  schemeKind,
} from "../broker";
import {
  asksForArguments,
  askAction as composioAskAction,
  VERSION_ARG,
} from "../composio";
import type { PluginAuditStore } from "./audit-store";
import {
  type BrokeredAppRow,
  type BrokeredProbe,
  IDENTITY_ACTION,
  iso,
  PluginRefusedError,
} from "./types";

/**
 * Shared read-only lookup for resolving which `mcp_servers` row answers for a Composio toolkit URL.
 * Deterministic SQL `ORDER BY id` ensures listing, probing, connecting, and disconnecting agree.
 */
export function createBrokeredAppLookup(database: Database) {
  async function brokeredAppRowsAt(
    urls: string[],
  ): Promise<Map<string, BrokeredAppRow>> {
    const answering = new Map<string, BrokeredAppRow>();
    if (urls.length === 0) return answering;
    const rows = await database
      .select({
        id: mcpServers.id,
        url: mcpServers.url,
        authScheme: mcpServers.authScheme,
      })
      .from(mcpServers)
      .where(inArray(mcpServers.url, urls))
      .orderBy(asc(mcpServers.id));
    for (const row of rows) {
      if (!answering.has(row.url)) {
        answering.set(row.url, { id: row.id, authScheme: row.authScheme });
      }
    }
    return answering;
  }

  async function brokeredAppRow(
    toolkit: string,
  ): Promise<BrokeredAppRow | null> {
    const url = `composio://${toolkit}`;
    return (await brokeredAppRowsAt([url])).get(url) ?? null;
  }

  async function brokeredAppScheme(toolkit: string): Promise<string | null> {
    return (await brokeredAppRow(toolkit))?.authScheme ?? null;
  }

  async function brokeredAppKind(toolkit: string): Promise<SchemeKind> {
    return schemeKind(await brokeredAppScheme(toolkit));
  }

  return {
    brokeredAppRow,
    brokeredAppRowsAt,
    brokeredAppScheme,
    brokeredAppKind,
  };
}

export type BrokeredAppLookup = ReturnType<typeof createBrokeredAppLookup>;

export type BrokeredConnectionStoreDeps = {
  database: Database;
  audit: PluginAuditStore;
  credentials: CredentialStore;
  broker?: ComposioBroker;
  lookup: BrokeredAppLookup;
};

/**
 * Manages Composio brokered user connections: listing, probing, confirming,
 * field-based key connection, re-checking, disconnecting, and user offboarding retirement.
 */
export function createBrokeredConnectionStore(
  deps: BrokeredConnectionStoreDeps,
) {
  const { database, audit, credentials, broker, lookup } = deps;

  async function brokeredConnection(input: {
    toolkit: string;
    userId: string;
  }): Promise<{ connectedAt: string } | null> {
    const [row] = await database
      .select({ connectedAt: composioConnections.connectedAt })
      .from(composioConnections)
      .where(
        and(
          eq(composioConnections.toolkit, input.toolkit),
          eq(composioConnections.userId, input.userId),
        ),
      )
      .limit(1);
    if (!row) return null;
    return { connectedAt: iso(row.connectedAt) ?? "" };
  }

  /** Selects a safe read-only, non-destructive, versioned, argument-less action for key probing. */
  async function probeActionFor(
    serverId: string,
  ): Promise<{ name: string; version: string } | null> {
    const actions = await database
      .select({
        name: mcpTools.name,
        inputSchema: mcpTools.inputSchema,
        effect: mcpTools.effect,
        destructive: mcpTools.destructive,
        version: mcpTools.version,
      })
      .from(mcpTools)
      .where(eq(mcpTools.serverId, serverId))
      .orderBy(asc(mcpTools.name));

    const safe = actions.flatMap((action) => {
      if (action.effect !== "read" || action.destructive) return [];
      const version = action.version?.trim();
      if (!version) return [];
      if (asksForArguments(action.inputSchema)) return [];
      return [{ name: action.name, version }];
    });

    const identity = safe.find((action) => IDENTITY_ACTION.test(action.name));
    return identity ?? safe[0] ?? null;
  }

  async function recordBrokeredConnection(input: {
    toolkit: string;
    userId: string;
    verified: boolean;
    probeAction: string | null;
    only?: "a row that is still there";
  }): Promise<{ verifiedAt: Date | null; wrote: boolean }> {
    const verifiedAt = input.verified ? new Date() : null;
    const set = {
      verified: input.verified,
      verifiedAt,
      probeAction: input.probeAction,
      updatedAt: new Date(),
    };

    if (input.only === "a row that is still there") {
      const written = await database
        .update(composioConnections)
        .set(set)
        .where(
          and(
            eq(composioConnections.toolkit, input.toolkit),
            eq(composioConnections.userId, input.userId),
          ),
        )
        .returning({ userId: composioConnections.userId });
      return { verifiedAt, wrote: written.length > 0 };
    }

    await database
      .insert(composioConnections)
      .values({
        toolkit: input.toolkit,
        userId: input.userId,
        verified: input.verified,
        verifiedAt,
        probeAction: input.probeAction,
      })
      .onConflictDoUpdate({
        target: [composioConnections.toolkit, composioConnections.userId],
        set,
      });
    return { verifiedAt, wrote: true };
  }

  async function probeBrokeredConnection(input: {
    toolkit: string;
    userId: string;
    accountId?: string;
  }): Promise<BrokeredProbe> {
    const app = await lookup.brokeredAppRow(input.toolkit);
    const candidate = app ? await probeActionFor(app.id) : null;
    if (candidate === null) {
      return { outcome: "nothing", probe: null };
    }

    const { result, answered } = await composioAskAction(
      {
        url: `composio://${input.toolkit}`,
        actorId: input.userId,
        ...(input.accountId === undefined
          ? {}
          : { accountId: input.accountId }),
      },
      candidate.name,
      { [VERSION_ARG]: candidate.version },
    );

    if (!answered) {
      return {
        outcome: "unreachable",
        probe: null,
        attempted: candidate.name,
        sentence: result.text,
      };
    }

    return result.isError
      ? {
          outcome: "complained",
          probe: candidate.name,
          sentence: result.text,
        }
      : { outcome: "answered", probe: candidate.name };
  }

  return {
    brokeredConnection,
    probeActionFor,
    recordBrokeredConnection,
    probeBrokeredConnection,

    async brokeredConnectionsFor(userId: string): Promise<
      {
        serverId: string;
        scope: string;
        connectedAt: string;
        verified: boolean;
        verifiedAt: string | null;
        probe: string | null;
        checkable: boolean;
      }[]
    > {
      const connections = await database
        .select({
          toolkit: composioConnections.toolkit,
          connectedAt: composioConnections.connectedAt,
          verified: composioConnections.verified,
          verifiedAt: composioConnections.verifiedAt,
          probeAction: composioConnections.probeAction,
        })
        .from(composioConnections)
        .where(eq(composioConnections.userId, userId));

      const named = await lookup.brokeredAppRowsAt(
        connections.map((row) => `composio://${row.toolkit}`),
      );

      const rows = connections
        .flatMap((row) => {
          const serverId = named.get(`composio://${row.toolkit}`)?.id;
          return serverId === undefined ? [] : [{ ...row, serverId }];
        })
        .sort((left, right) => {
          if (left.serverId < right.serverId) return -1;
          return left.serverId > right.serverId ? 1 : 0;
        });

      return await Promise.all(
        rows.map(async (row) => ({
          serverId: row.serverId,
          scope: "",
          connectedAt: iso(row.connectedAt) ?? "",
          verified: row.verified,
          verifiedAt: iso(row.verifiedAt),
          probe: row.probeAction,
          checkable: (await probeActionFor(row.serverId)) !== null,
        })),
      );
    },

    async confirmBrokeredConnection(input: {
      toolkit: string;
      userId: string;
    }): Promise<{ connected: boolean }> {
      if (!broker) throw new BrokerUnconfiguredError();

      const connected = await broker.isConnected({
        userId: input.userId,
        toolkit: input.toolkit,
      });
      if (!connected) {
        await database
          .delete(composioConnections)
          .where(
            and(
              eq(composioConnections.toolkit, input.toolkit),
              eq(composioConnections.userId, input.userId),
            ),
          );
        return { connected: false };
      }

      const [held] = await database
        .select({ verified: composioConnections.verified })
        .from(composioConnections)
        .where(
          and(
            eq(composioConnections.toolkit, input.toolkit),
            eq(composioConnections.userId, input.userId),
          ),
        )
        .limit(1);
      const existing = held !== undefined;

      const kind = await lookup.brokeredAppKind(input.toolkit);
      type _ConfirmDecides = Decides<
        SchemeKind,
        {
          key: "leaves an existing row exactly as it is; records a new one as unchecked";
          consent: "records the vendor's yes as a verification the first time, and leaves an already-consented row alone";
          none: "writes nothing and files nothing — there is no account here for a row to be about";
          unreadable: "treated as a key app is — nothing already recorded is overwritten";
        }
      >;

      if (kind === "none") return { connected: true };

      if (kind === "consent" && !held?.verified) {
        await recordBrokeredConnection({
          toolkit: input.toolkit,
          userId: input.userId,
          verified: true,
          probeAction: null,
        });
      } else if (kind !== "consent" && !existing) {
        await recordBrokeredConnection({
          toolkit: input.toolkit,
          userId: input.userId,
          verified: false,
          probeAction: null,
        });
      }

      if (!existing) {
        await audit.recordAccountConnected({
          serverId: input.toolkit,
          actor: input.userId,
          scope: "",
          reconnected: false,
        });
      }

      return { connected: true };
    },

    async connectBrokeredWithFields(input: {
      toolkit: string;
      userId: string;
      values: Record<string, string>;
    }): Promise<{ connected: true; verified: boolean; probe: string | null }> {
      if (!broker) throw new BrokerUnconfiguredError();

      type _ConnectWithFieldsDecides = Decides<
        SchemeKind,
        {
          key: "connects, then checks the key it was just handed";
          consent: "refuses — not an app this deployment connects with values somebody types";
          none: "the same refusal — an app that needs no credential has nowhere to put one";
          unreadable: "the same refusal, reached by elimination rather than by decision";
        }
      >;
      type _ConnectWithFieldsRecords = Decides<
        BrokeredProbe["outcome"],
        {
          nothing: "the account stands, recorded unchecked with a null probe";
          answered: "the account stands, recorded verified under the probe's name";
          complained: "the account stands, recorded unchecked under the probe's name, and the press reports what the app said";
          unreachable: "the account stands, recorded unchecked, with the attempt on the trail";
        }
      >;

      const authScheme = await lookup.brokeredAppScheme(input.toolkit);
      if (!isFieldScheme(authScheme)) {
        throw new BrokerRefusalError(
          `${input.toolkit} is not an app this deployment connects with values somebody types, so nothing was sent. Open the app on the Plugins page and connect it the way it asks for; if it is not listed there at all, an administrator has to enable it first.`,
        );
      }

      const { accountId } = await broker.connectWithFields({
        userId: input.userId,
        toolkit: input.toolkit,
        authScheme,
        values: input.values,
      });

      const probed = await probeBrokeredConnection({
        toolkit: input.toolkit,
        userId: input.userId,
        accountId,
      });

      const existing = await brokeredConnection({
        toolkit: input.toolkit,
        userId: input.userId,
      });

      // Record field NAMES only, never secret values.
      await audit.recordAccountConnected({
        serverId: input.toolkit,
        actor: input.userId,
        scope: "",
        reconnected: existing !== null,
        fields: Object.keys(input.values).sort(),
      });

      if (probed.outcome === "complained") {
        await recordBrokeredConnection({
          toolkit: input.toolkit,
          userId: input.userId,
          verified: false,
          probeAction: probed.probe,
        });
        await audit.recordConnectionVerified({
          toolkit: input.toolkit,
          actor: input.userId,
          action: probed.probe,
          verified: false,
        });
        throw new PluginRefusedError(
          `${input.toolkit} was connected, and the check this deployment then ran against it did not come back clean: ${probed.sentence} That may be the key, and it may be the app — what came back does not say which — so the account is left standing and recorded as unchecked. Re-check it on the Plugins page once, and if it still will not answer, disconnect it and connect it again with a fresh key.`,
          null,
        );
      }

      const probe = probed.probe;
      const verified = probed.outcome === "answered";

      await recordBrokeredConnection({
        toolkit: input.toolkit,
        userId: input.userId,
        verified,
        probeAction: probe,
      });

      await audit.recordConnectionVerified({
        toolkit: input.toolkit,
        actor: input.userId,
        action: probe,
        verified,
        ...(probed.outcome === "unreachable"
          ? { unreachable: probed.sentence }
          : {}),
      });

      return { connected: true, verified, probe };
    },

    async recheckBrokeredConnection(input: {
      toolkit: string;
      userId: string;
    }): Promise<{
      verified: boolean;
      verifiedAt: string | null;
      probe: string | null;
    }> {
      if (!broker) throw new BrokerUnconfiguredError();

      type _RecheckDecides = Decides<
        SchemeKind,
        {
          key: "spends a call against the key this deployment holds";
          consent: "refuses — there is no key here to re-check";
          none: "the same refusal — there is no account, let alone a key, to check";
          unreadable: "the same refusal, which is the closed direction";
        }
      >;
      type _RecheckRecords = Decides<
        BrokeredProbe["outcome"],
        {
          nothing: "writes nothing and files nothing; answers the held row beside a null probe";
          answered: "records verified under the probe's name, and files the check";
          complained: "records unchecked under the probe's name, files the check, then reports what the app said";
          unreachable: "writes nothing and files nothing; refuses with Composio's own sentence";
        }
      >;

      if ((await lookup.brokeredAppKind(input.toolkit)) !== "key") {
        throw new PluginRefusedError(
          `${input.toolkit} is not an app this deployment holds a key for, so there is nothing here to re-check. It was connected at ${input.toolkit}'s own sign-in screen, and if it has stopped working, disconnecting it on the Plugins page and connecting it again is what fixes it.`,
          null,
        );
      }

      const [held] = await database
        .select({
          verified: composioConnections.verified,
          verifiedAt: composioConnections.verifiedAt,
        })
        .from(composioConnections)
        .where(
          and(
            eq(composioConnections.toolkit, input.toolkit),
            eq(composioConnections.userId, input.userId),
          ),
        )
        .limit(1);

      if (!held) {
        throw new PluginRefusedError(
          `You have no connection to ${input.toolkit} here, so there is nothing to re-check. Connect it on the Plugins page and it will be checked as it is made.`,
          null,
        );
      }

      const probed = await probeBrokeredConnection(input);

      if (probed.outcome === "unreachable") {
        throw new PluginRefusedError(
          `${input.toolkit} could not be checked just now: ${probed.sentence} Nothing here changed — your connection is still recorded exactly as the last check left it — so pressing Re-check again when Composio is answering is the whole of the retry.`,
          null,
        );
      }

      if (probed.outcome === "nothing") {
        return {
          verified: held.verified,
          verifiedAt: iso(held.verifiedAt),
          probe: null,
        };
      }

      const probe = probed.probe;
      const verified = probed.outcome === "answered";
      const { verifiedAt, wrote } = await recordBrokeredConnection({
        toolkit: input.toolkit,
        userId: input.userId,
        verified,
        probeAction: probe,
        only: "a row that is still there",
      });

      if (!wrote) {
        throw new PluginRefusedError(
          `Your connection to ${input.toolkit} was disconnected while this check was still running, so nothing was recorded about it: what the check found is about an account you no longer have here. Connect ${input.toolkit} again on the Plugins page if that was not what you meant.`,
          null,
        );
      }

      await audit.recordConnectionVerified({
        toolkit: input.toolkit,
        actor: input.userId,
        action: probe,
        verified,
      });

      if (probed.outcome === "complained") {
        throw new PluginRefusedError(
          `The check this deployment ran against ${input.toolkit} did not come back clean: ${probed.sentence} That may be the key and it may be the app — what came back does not say which — so your connection here is recorded as unchecked until a check does come back clean. Nothing was disconnected: press Re-check again in a few minutes, and fix the key at ${input.toolkit} if it keeps answering the same way.`,
          null,
        );
      }

      return { verified: true, verifiedAt: iso(verifiedAt), probe };
    },

    async disconnectBrokered(input: {
      toolkit: string;
      userId: string;
      by: string;
      reason: "self" | "person_removed";
    }): Promise<{ vendorRevocationRequested: boolean }> {
      if (!broker) throw new BrokerUnconfiguredError();

      type _DisconnectDecides = Decides<
        SchemeKind,
        {
          key: "claims no vendor revocation — nothing at the vendor holds this key";
          consent: "reports the vendor's own withdrawal as asked for";
          none: "reports whatever the vendor says it ended, which for an app with no account is nothing";
          unreadable: "reports it as asked for too, which is the claim that cannot be too weak";
        }
      >;

      const fieldScheme =
        (await lookup.brokeredAppKind(input.toolkit)) === "key";

      // Always revoke at broker BEFORE deleting local row so failures stay recoverable.
      const ended = await broker.revoke({
        userId: input.userId,
        toolkit: input.toolkit,
      });
      const vendorRevocationRequested = fieldScheme ? false : ended;

      const [deleted] = await database
        .delete(composioConnections)
        .where(
          and(
            eq(composioConnections.toolkit, input.toolkit),
            eq(composioConnections.userId, input.userId),
          ),
        )
        .returning({ toolkit: composioConnections.toolkit });

      if (deleted || ended) {
        await audit.recordAccountDisconnected({
          serverId: input.toolkit,
          actor: input.by,
          owner: input.userId,
          reason: input.reason,
          vendorRevocationRequested,
        });
      }

      return { vendorRevocationRequested };
    },

    /** Retires all vault OAuth tokens and Composio brokered connections for an offboarded user. */
    async retireConnectionsFor(
      userId: string,
      by: string,
    ): Promise<{ retired: number }> {
      if (!userId) return { retired: 0 };

      const owned = await database
        .select({
          id: credentialRows.id,
          provider: credentialRows.provider,
          revokedAt: credentialRows.revokedAt,
        })
        .from(credentialRows)
        .where(
          and(
            eq(credentialRows.kind, "mcp_user_token"),
            eq(credentialRows.keyId, userId),
          ),
        );

      let retired = 0;
      for (const credential of owned) {
        if (credential.revokedAt) continue;
        await credentials.revoke(credential.id);
        retired += 1;
        await audit.recordAccountDisconnected({
          serverId: credential.provider,
          actor: by,
          owner: userId,
          reason: "person_removed",
          vendorRevocationRequested: false,
        });
      }

      await database
        .delete(mcpUserCredentials)
        .where(eq(mcpUserCredentials.userId, userId));

      const brokered = await database
        .select({ toolkit: composioConnections.toolkit })
        .from(composioConnections)
        .where(eq(composioConnections.userId, userId))
        .orderBy(asc(composioConnections.toolkit));

      const withdrawn: { toolkit: string; requested: boolean }[] = [];
      const refusals: unknown[] = [];
      for (const connection of brokered) {
        try {
          withdrawn.push({
            toolkit: connection.toolkit,
            requested: broker
              ? await broker.revoke({ userId, toolkit: connection.toolkit })
              : false,
          });
        } catch (error) {
          refusals.push(error);
        }
      }

      if (withdrawn.length > 0) {
        await database.delete(composioConnections).where(
          and(
            eq(composioConnections.userId, userId),
            inArray(
              composioConnections.toolkit,
              withdrawn.map((entry) => entry.toolkit),
            ),
          ),
        );
      }

      for (const connection of withdrawn) {
        retired += 1;
        await audit.recordAccountDisconnected({
          serverId: connection.toolkit,
          actor: by,
          owner: userId,
          reason: "person_removed",
          vendorRevocationRequested: connection.requested,
        });
      }

      if (refusals.length > 0) throw refusals[0];

      return { retired };
    },
  };
}

export type BrokeredConnectionStore = ReturnType<
  typeof createBrokeredConnectionStore
>;
