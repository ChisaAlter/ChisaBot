import {
  BACKGROUND_CAPACITY,
  backgroundCount,
  lockBackgroundAccount,
  reportCapacityState,
} from "../conversations/capacity";
import {
  createRecoveryPersistenceRetry,
  type RecoveryPersistenceRetry,
} from "../conversations/recovery-persistence-retry";
import { createDshRunJournal } from "../conversations/run-journal";
import {
  hasOrganizationMembersTable,
  organizationValueSql,
} from "../organizations/sql";
import {
  type ConversationStore,
  type LeaseIdentity,
  record,
  type ThreadCreation,
  type ThreadIdentity,
  type ThreadLock,
  ttl,
} from "./conversation-store";
import { closeInterruptedRun, settleInterruptedRun } from "./interrupted-runs";
import {
  LocalConversationError,
  type LocalHistoryMessage,
  toLocalHistoryMessage,
} from "./message-preparation";
export class LocalConversationClient {
  /**
   * 收尾保存（closeInterruptedRun 写收尾事件与消息快照）失败必须重试到成功为止
   * （OpenBot #41967 同类）：sweep 把 run 标成 interrupted 后下一轮 SQL 不再匹配，
   * 失败一次不重试就是永久丢失——侧线程永远停在「Thinking」。
   */
  private readonly persistenceRetry: RecoveryPersistenceRetry;

  constructor(
    private readonly store: ConversationStore,
    persistenceRetry?: RecoveryPersistenceRetry,
  ) {
    this.persistenceRetry =
      persistenceRetry ?? createRecoveryPersistenceRetry();
  }

  async getThread(identity: ThreadIdentity) {
    return record(await this.store.ownedMeta(identity));
  }

  async getOrCreateThread(identity: ThreadCreation) {
    if (!identity.threadId || !identity.userId || !identity.agentId)
      throw new LocalConversationError(
        "Thread, user, and agent are required",
        400,
      );
    const orgValue = organizationValueSql({
      hasTable: await hasOrganizationMembersTable(this.store.database),
      userParam: "$2",
    });
    await this.store.database.$client.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, organization_id)
       VALUES ($1, $2, $3, ${orgValue})
       ON CONFLICT (id) DO NOTHING`,
      [identity.threadId, identity.userId, identity.agentId],
    );
    const row = await this.store.ownedMeta(identity);
    if (row.agent_id !== identity.agentId)
      throw new LocalConversationError(
        "Thread belongs to a different agent",
        409,
      );
    return record(row);
  }

  async getThreadMessages(
    identity: ThreadIdentity,
  ): Promise<{ messages: LocalHistoryMessage[] }> {
    return {
      messages: (await this.store.ownedMessages(identity)).map(
        toLocalHistoryMessage,
      ),
    };
  }

  async acquireThreadLease(identity: ThreadLock) {
    await this.getOrCreateThread(identity);
    for (;;) {
      identity.signal?.throwIfAborted();
      if (identity.background) {
        const refusal = await createDshRunJournal(
          this.store.database,
        ).continuationRefusal(identity.threadId, identity.runId);
        if (refusal) throw new LocalConversationError(refusal, 409);
      }
      const rows = await this.store.database.$client.begin(async (tx) => {
        if (identity.background) {
          await lockBackgroundAccount(tx, identity.userId);
          if (
            (await backgroundCount(tx, identity.userId)) >= BACKGROUND_CAPACITY
          )
            return null;
        }
        const claimed = await tx.unsafe(
          `UPDATE chisabot_local_threads SET run_id = $2,
       lock_expires_at = now() + $5 * interval '1 second', updated_at = now()
       WHERE id = $1 AND owner_user_id = $3 AND agent_id = $4
       AND (run_id IS NULL OR lock_expires_at <= now() OR run_id = $2)
       AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=$1 AND d.run_id<>$2 AND d.status IN ('admitting','observing','projecting')) RETURNING id`,
          [
            identity.threadId,
            identity.runId,
            identity.userId,
            identity.agentId,
            ttl(identity.ttlSeconds),
          ],
        );
        if (claimed.length && identity.background)
          await tx.unsafe(
            'UPDATE chisabot_local_runs SET execution=coalesce(execution,\'{"kind":"background"}\'::jsonb) WHERE thread_id=$1 AND run_id=$2',
            [identity.threadId, identity.runId],
          );
        return claimed;
      });
      if (!rows) {
        reportCapacityState("waiting");
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (rows.length === 0)
        throw new LocalConversationError("Thread already running", 409);
      if (identity.background) reportCapacityState("admitted");
      return { threadId: identity.threadId, runId: identity.runId };
    }
  }

  async renewThreadLease(identity: LeaseIdentity & { ttlSeconds: number }) {
    const rows = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET lock_expires_at = now() + $3 * interval '1 second'
       WHERE id = $1 AND run_id = $2 AND lock_expires_at > now() RETURNING id`,
      [identity.threadId, identity.runId, ttl(identity.ttlSeconds)],
    );
    if (rows.length === 0)
      throw new LocalConversationError("Thread lock expired or changed", 409);
    return { threadId: identity.threadId, runId: identity.runId };
  }

  /**
   * 进程启动时调用：本进程还没跑任何一轮，库里残留的线程锁都来自已经退出的进程（容器重启、更新换镜像、崩溃）。
   * 不清掉的话，被打断的那个对话要等锁的 120 秒到期才能再发消息，期间每次发送都是 409「Thread already running」，
   * 用户看到的就是「发消息没反应」。一个数据库只跑一个 ChisaBot 进程（compose 先停旧容器再起新的）；
   * 多副本部署设 CHISABOT_RELEASE_LOCKS_ON_START=0 关掉。
   */
  async releaseOrphanedLocks(): Promise<{
    threads: number;
    runs: number;
    closed: number;
  }> {
    await this.store.database.$client.unsafe(
      "UPDATE chisabot_local_runs SET status='capacity_wait' WHERE status='reserved'",
    );
    const runs = await this.store.database.$client.unsafe<
      { thread_id: string; run_id: string }[]
    >(
      `UPDATE chisabot_local_runs SET status = 'interrupted', finished_at = now()
       WHERE status = 'running' AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_runs.thread_id AND d.run_id=chisabot_local_runs.run_id AND d.status IN ('admitting','observing','projecting')) RETURNING thread_id, run_id`,
    );
    const threads = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_threads.id AND d.run_id=chisabot_local_threads.run_id AND d.status IN ('admitting','observing','projecting')) RETURNING id`,
    );
    let closed = 0;
    for (const run of runs) {
      // 失败进 2s 起步双倍退避到 60s 的后台重试直到保存成功（OpenBot #41967 同类）；
      // sweep 把 run 标成 interrupted 后下一轮 SQL 不再匹配，失败不重试就是永久丢失。
      // 同步计数只记首次即成功的；重试是幂等的同一动作。
      let firstTry = true;
      let firstSucceeded = false;
      await this.persistenceRetry.persistUntilSaved({
        key: `close-interrupted-run:${run.run_id}`,
        action: "close-interrupted-run",
        runId: run.run_id,
        run: async () => {
          const didClose = await closeInterruptedRun(
            this.store.database,
            run.thread_id,
            run.run_id,
          );
          if (firstTry) {
            firstSucceeded = didClose;
            firstTry = false;
          }
        },
      });
      if (firstSucceeded) closed++;
    }
    return { threads: threads.length, runs: runs.length, closed };
  }

  /** 为单条被中断的运行补齐收尾事件与确定性规则摘要。 */
  async closeInterruptedRun(threadId: string, runId: string): Promise<boolean> {
    return closeInterruptedRun(this.store.database, threadId, runId);
  }

  /** 这个进程里没有对应的运行（上一个进程留下的锁）：按停止时直接释放，用户不用干等锁到期。 */
  async releaseOrphanedLock(
    threadId: string,
    runId?: string,
  ): Promise<boolean> {
    const owner = runId ?? (await this.store.threadMeta(threadId)).run_id;
    if (!owner) return false;
    return settleInterruptedRun(
      this.store.database,
      threadId,
      owner,
      "release",
    );
  }

  async releaseThreadLease(identity: LeaseIdentity): Promise<void> {
    await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE id = $1 AND run_id = $2`,
      [identity.threadId, identity.runId],
    );
  }

  /**
   * Track B：进程存活期间周期性清「已过期仍占着 run_id」的锁，以及把对应 running 标成 interrupted。
   * 启动时的 releaseOrphanedLocks 管重启；这里管运行中 renewal 停了却没走到 finally 的边角。
   */
  async sweepExpiredLocks(): Promise<{
    threads: number;
    runs: number;
    closed: number;
  }> {
    const runs = await this.store.database.$client.unsafe<
      { thread_id: string; run_id: string }[]
    >(
      `UPDATE chisabot_local_runs r SET status = 'interrupted', finished_at = now()
       FROM chisabot_local_threads t
       WHERE r.thread_id = t.id AND r.run_id = t.run_id AND r.status IN ('running', 'reserved')
         AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=r.thread_id AND d.run_id=r.run_id AND d.status IN ('admitting','observing','projecting'))
         AND (t.lock_expires_at IS NULL OR t.lock_expires_at <= now())
       RETURNING r.thread_id, r.run_id`,
    );
    const threads = await this.store.database.$client.unsafe(
      `UPDATE chisabot_local_threads SET run_id = NULL, lock_expires_at = NULL
       WHERE run_id IS NOT NULL AND (lock_expires_at IS NULL OR lock_expires_at <= now())
       AND NOT EXISTS(SELECT 1 FROM chisabot_dsh_runs d WHERE d.thread_id=chisabot_local_threads.id AND d.run_id=chisabot_local_threads.run_id AND d.status IN ('admitting','observing','projecting'))
       RETURNING id`,
    );
    let closed = 0;
    for (const run of runs) {
      // 失败进 2s 起步双倍退避到 60s 的后台重试直到保存成功（OpenBot #41967 同类）；
      // sweep 把 run 标成 interrupted 后下一轮 SQL 不再匹配，失败不重试就是永久丢失。
      // 同步计数只记首次即成功的；重试是幂等的同一动作。
      let firstTry = true;
      let firstSucceeded = false;
      await this.persistenceRetry.persistUntilSaved({
        key: `close-interrupted-run:${run.run_id}`,
        action: "close-interrupted-run",
        runId: run.run_id,
        run: async () => {
          const didClose = await closeInterruptedRun(
            this.store.database,
            run.thread_id,
            run.run_id,
          );
          if (firstTry) {
            firstSucceeded = didClose;
            firstTry = false;
          }
        },
      });
      if (firstSucceeded) closed++;
    }
    return { threads: threads.length, runs: runs.length, closed };
  }
}
