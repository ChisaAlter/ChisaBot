import type { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import type { Database } from "./client";

export type NotificationSubscription = {
  stop(): Promise<void>;
};

export type DatabaseNotificationDriver = {
  listen(
    topic: string,
    onPayload: (payload: string) => void,
    onReconnect?: () => void,
  ): Promise<NotificationSubscription>;
};

/**
 * PostgreSQL `LISTEN/NOTIFY` driver using a dedicated single-connection `postgres.js` client per subscription.
 * Preserves exact reconnect (`onlisten`) semantics for multi-instance deployments.
 */
export function createPostgresNotificationDriver(
  databaseUrl: string,
): DatabaseNotificationDriver {
  return {
    async listen(
      topic: string,
      onPayload: (payload: string) => void,
      onReconnect?: () => void,
    ): Promise<NotificationSubscription> {
      const connection = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      let stopped = false;
      try {
        await connection.listen(topic, onPayload, onReconnect);
      } catch (error) {
        await connection.end({ timeout: 5 }).catch(() => undefined);
        throw error;
      }
      return {
        async stop(): Promise<void> {
          if (stopped) return;
          stopped = true;
          await connection.end({ timeout: 5 }).catch(() => undefined);
        },
      };
    },
  };
}

/**
 * Embedded PGlite `LISTEN/NOTIFY` driver using `pg.listen(topic, callback)` in-process with zero TCP sockets.
 */
export function createPgliteNotificationDriver(
  pg: Pick<PGlite, "listen">,
): DatabaseNotificationDriver {
  return {
    async listen(
      topic: string,
      onPayload: (payload: string) => void,
      onReconnect?: () => void,
    ): Promise<NotificationSubscription> {
      const unlisten = await pg.listen(topic, (payload) => {
        onPayload(payload);
      });
      // Match postgres.js `onlisten`, which fires once when the subscription is first established.
      onReconnect?.();
      let stopped = false;
      return {
        async stop(): Promise<void> {
          if (stopped) return;
          stopped = true;
          await unlisten().catch(() => undefined);
        },
      };
    },
  };
}

export async function notifyDatabaseTopic(
  database: Database,
  topic: string,
  payload: string,
) {
  return await database.execute(sql`select pg_notify(${topic}, ${payload})`);
}
