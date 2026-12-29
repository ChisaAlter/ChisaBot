import { and, eq, sql } from "drizzle-orm";
import {
  DEFAULT_USER_PREFERENCES,
  normalizeBusySendMode,
  type UserPreferences,
} from "../../shared/user-preferences";
import type { Database } from "./db/client";
import { users } from "./db/schema";

/**
 * 服务端扩展偏好：`continueUnfinishedWork` 控制机器人是否在回合结束后继续未完成的工作
 * （自动 follow-up / 续跑）。默认 true 保持现状；关闭后只停主动续跑，断线恢复与审批续执行不受影响。
 * 共享类型在 shared/user-preferences.ts（本波不改 shared），这里以扩展类型承载并原样保留未知 JSON。
 */
export type ServerUserPreferences = UserPreferences & {
  /** Optional on the type so existing test doubles and older stored JSON stay assignable. */
  continueUnfinishedWork?: boolean;
};

export const DEFAULT_CONTINUE_UNFINISHED_WORK = true;

const DEFAULT_SERVER_USER_PREFERENCES: ServerUserPreferences = {
  ...DEFAULT_USER_PREFERENCES,
  continueUnfinishedWork: DEFAULT_CONTINUE_UNFINISHED_WORK,
};

export type UserPreferencesStore = {
  read: (userId: string) => Promise<ServerUserPreferences>;
  patch: (
    userId: string,
    preferences: Partial<ServerUserPreferences>,
  ) => Promise<ServerUserPreferences>;
  clearMainBotIfMatches?: (
    userId: string,
    expectedAgentId: string,
  ) => Promise<boolean>;
};

/** Expose supported preferences while retaining unrelated stored JSON for other readers. */
function supportedPreferences(
  stored: Partial<ServerUserPreferences> | null,
): ServerUserPreferences {
  const merged = { ...DEFAULT_SERVER_USER_PREFERENCES, ...stored };
  const result = Object.fromEntries(
    Object.keys(DEFAULT_SERVER_USER_PREFERENCES).map((key) => [
      key,
      merged[key as keyof ServerUserPreferences],
    ]),
  ) as ServerUserPreferences;
  return {
    ...result,
    busySendMode: normalizeBusySendMode(result.busySendMode),
    continueUnfinishedWork: result.continueUnfinishedWork !== false,
  };
}

let configuredStore: UserPreferencesStore | undefined;

/** Register the deployment store so turn entry points can read preferences without a handle. */
export function configureUserPreferencesStore(store: UserPreferencesStore): void {
  configuredStore = store;
}

/** Read the continue-unfinished-work switch; missing store/read failures keep the default (on). */
export async function readContinueUnfinishedWork(
  userId: string,
): Promise<boolean> {
  if (!configuredStore) return DEFAULT_CONTINUE_UNFINISHED_WORK;
  try {
    return (await configuredStore.read(userId)).continueUnfinishedWork !== false;
  } catch {
    return DEFAULT_CONTINUE_UNFINISHED_WORK;
  }
}

export function createUserPreferencesStore(
  database: Database,
): UserPreferencesStore {
  const store: UserPreferencesStore = {
    async read(userId) {
      const [user] = await database
        .select({ preferences: users.preferences })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!user) throw new Error("User preferences could not be found.");
      return supportedPreferences(user.preferences);
    },
    async patch(userId, preferences) {
      const [user] = await database
        .update(users)
        .set({
          // Merge in Postgres so simultaneous updates to different preferences are preserved.
          preferences: sql`${users.preferences} || ${JSON.stringify(preferences)}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ preferences: users.preferences });
      if (!user) throw new Error("User preferences could not be saved.");
      return supportedPreferences(user.preferences);
    },
    async clearMainBotIfMatches(userId, expectedAgentId) {
      const rows = await database
        .update(users)
        .set({
          preferences: sql`${users.preferences} || '{"mainBotId": null}'::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(users.id, userId),
            sql`${users.preferences}->>'mainBotId' = ${expectedAgentId}`,
          ),
        )
        .returning({ id: users.id });
      return rows.length > 0;
    },
  };
  configureUserPreferencesStore(store);
  return store;
}
