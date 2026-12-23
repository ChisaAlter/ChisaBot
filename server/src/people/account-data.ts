import type { Database } from "../db/client";

const OWNER_COLUMNS = [
  "owner_user_id",
  "user_id",
  "actor_user_id",
  "uploaded_by",
  "actor_id",
  "creator_actor_id",
] as const;

const EXPORT_EXCLUDED = new Set([
  "users",
  "audit_events",
  "revoked_access",
  "verifications",
  "sessions",
  "accounts",
  "user_roles",
  "sso_providers",
  "scim_connections",
  "scim_groups",
  "scim_group_members",
  "scim_users",
  "scim_subjects",
  "scim_identity_tombstones",
  "scim_projection_grants",
  "scim_connection_bindings",
]);

const DELETE_EXCLUDED = new Set([
  "users",
  "audit_events",
  "revoked_access",
  "verifications",
]);

const SECRET_COLUMNS = new Set([
  "encrypted_value",
  "encrypted_password",
  "encrypted_access_token",
  "encrypted_secret",
  "secrets",
  "value",
  "api_key",
  "token",
  "token_hash",
  "callback_token_hash",
  "password",
  "password_hash",
  "private_key",
  "refresh_token",
  "access_token",
  "calendar_ics_enc",
  "imap_pass_enc",
  "secret",
]);

const BINARY_COLUMNS = new Set([
  "bytes",
  "data",
  "image",
  "frame",
  "snapshot",
  "elements",
  "draft_html",
  "published_html",
  "draft_css",
  "published_css",
  "draft_js_functions",
  "published_js_functions",
]);

type Row = Record<string, unknown>;

type Reserved = {
  unsafe: <T = Row[]>(query: string, params?: unknown[]) => Promise<T & { count?: number }>;
  release: () => void;
};

type Tx = {
  unsafe: <T = Row[]>(query: string, params?: unknown[]) => Promise<T & { count?: number }>;
};

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function literal(value: unknown): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function inList(values: string[]): string {
  return values.length ? values.map(literal).join(",") : "null";
}

function isSecretColumn(column: string): boolean {
  const lower = column.toLowerCase();
  return (
    SECRET_COLUMNS.has(lower) ||
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("token") ||
    lower.includes("encrypted") ||
    lower.endsWith("_enc") ||
    lower.endsWith("_key")
  );
}

function isBinaryColumn(column: string): boolean {
  return BINARY_COLUMNS.has(column.toLowerCase());
}

async function tableColumns(
  client: Pick<Reserved, "unsafe">,
): Promise<Map<string, string[]>> {
  const rows = await client.unsafe<{ table_name: string; column_name: string }[]>(
    `select table_name, column_name
       from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position`,
  );
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const list = map.get(row.table_name) ?? [];
    list.push(row.column_name);
    map.set(row.table_name, list);
  }
  return map;
}

function ownedTables(
  columns: Map<string, string[]>,
  excluded: Set<string>,
): Array<{ table: string; columns: string[] }> {
  const result: Array<{ table: string; columns: string[] }> = [];
  for (const [table, cols] of columns) {
    if (excluded.has(table)) continue;
    const owners = cols.filter((col) =>
      (OWNER_COLUMNS as readonly string[]).includes(col),
    );
    if (owners.length) result.push({ table, columns: owners });
  }
  return result;
}

async function safeRows<T = Row>(
  client: Pick<Reserved, "unsafe">,
  query: string,
  params: unknown[] = [],
): Promise<T[]> {
  try {
    return (await client.unsafe<T[]>(query, params)) as T[];
  } catch {
    return [];
  }
}

export type AccountExport = {
  formatVersion: 1;
  exportedAt: string;
  user: Row;
  data: Record<string, Row[]>;
  notes: string[];
};

export async function exportAccountData(
  database: Database,
  userId: string,
): Promise<AccountExport | null> {
  const client = (await database.$client.reserve()) as unknown as Reserved;
  try {
    const users = await client.unsafe<Row[]>(
      `select id, email, name, image, email_verified, groups, created_at, updated_at,
              onboarding_step, onboarding_completed_at, last_signed_in_at, preferences
         from users where id = $1 limit 1`,
      [userId],
    );
    const user = users[0];
    if (!user) return null;

    const columns = await tableColumns(client);
    const data: Record<string, Row[]> = {};
    const notes: string[] = [
      "密钥、令牌、密码与加密字段以 [redacted] 标记，不包含明文。",
      "二进制文件内容（附件、截图、页面资源等）不包含在 JSON 导出中，仅保留元数据。",
      "审计日志用于安全与合规留存，不随账号导出；账号删除后仍按保留策略保留。",
    ];

    for (const { table, columns: owners } of ownedTables(columns, EXPORT_EXCLUDED)) {
      const cols = columns.get(table) ?? [];
      const select = cols
        .map((col) => {
          if (isSecretColumn(col)) return `${literal("[redacted]")} as ${quoteIdent(col)}`;
          if (isBinaryColumn(col)) return `${literal("[omitted]")} as ${quoteIdent(col)}`;
          return quoteIdent(col);
        })
        .join(", ");
      const where = owners.map((col) => `${quoteIdent(col)} = $1`).join(" or ");
      const rows = await safeRows(
        client,
        `select ${select} from ${quoteIdent(table)} where ${where}`,
        [userId],
      );
      if (rows.length) data[table] = rows;
    }

    const ownedAgents = await safeRows<{ agent_id: string }>(
      client,
      `select agent_id from agent_profiles where owner_user_id = $1`,
      [userId],
    );
    const agentIds = ownedAgents.map((row) => row.agent_id);
    if (agentIds.length) {
      data.agents = await safeRows(
        client,
        `select * from agents where id in (${inList(agentIds)})`,
      );
    }

    const mcpServers = await safeRows(
      client,
      `select * from mcp_servers where added_by = $1`,
      [userId],
    );
    if (mcpServers.length) data.mcp_servers = mcpServers;
    const serverIds = mcpServers
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string");
    if (serverIds.length) {
      const tools = await safeRows(
        client,
        `select * from mcp_tools where server_id in (${inList(serverIds)})`,
      );
      if (tools.length) data.mcp_tools = tools;
    }

    const credentials = await safeRows(
      client,
      `select id, kind, provider, key_id, metadata, revoked_at, created_at, updated_at
         from credentials
        where (kind = 'mcp_user_token' and key_id = $1)
           or id in (select credential_id from mcp_servers where added_by = $1)
           or id in (select credential_id from mcp_user_credentials where user_id = $1)
           or id in (select credential_id from responsibility_source_bindings where owner_user_id = $1)
           or id in (select credential_id from responsibility_triggers where owner_user_id = $1)`,
      [userId],
    );
    if (credentials.length) data.credentials = credentials;

    const connections = await safeRows<{ id: string }>(
      client,
      `select id from chisabot_im_connections where owner_user_id = $1`,
      [userId],
    );
    const connectionIds = connections.map((row) => row.id);
    if (connectionIds.length) {
      const chats = await safeRows(
        client,
        `select * from chisabot_im_chats where connection_id in (${inList(connectionIds)})`,
      );
      if (chats.length) data.chisabot_im_chats = chats;
      const logs = await safeRows(
        client,
        `select * from chisabot_im_logs where connection_id in (${inList(connectionIds)})`,
      );
      if (logs.length) data.chisabot_im_logs = logs;
    }

    const files = await safeRows<{ id: string }>(
      client,
      `select id from chisabot_chat_files where owner_user_id = $1`,
      [userId],
    );
    const fileIds = files.map((row) => row.id);
    const attachments = await safeRows<{ id: string }>(
      client,
      `select id from attachments where uploaded_by = $1`,
      [userId],
    );
    const attachmentIds = attachments.map((row) => row.id);
    if (fileIds.length || attachmentIds.length) {
      const descriptions = await safeRows(
        client,
        `select * from chisabot_image_descriptions
          where file_id in (${inList(fileIds)}) or attachment_id in (${inList(attachmentIds)})`,
      );
      if (descriptions.length) data.chisabot_image_descriptions = descriptions;
    }

    const skills = await safeRows<{ slug: string }>(
      client,
      `select slug from skills where owner_user_id = $1`,
      [userId],
    );
    const slugs = skills.map((row) => row.slug);
    if (slugs.length) {
      for (const table of [
        "chisabot_skill_revisions",
        "chisabot_skill_heads",
        "chisabot_skill_files",
      ]) {
        const rows = await safeRows(
          client,
          `select * from ${quoteIdent(table)} where skill_slug in (${inList(slugs)})`,
        );
        if (rows.length) data[table] = rows;
      }
    }

    if (agentIds.length) {
      const avatars = await safeRows(
        client,
        `select agent_id, kind, emoji, color, shape, mime, size_bytes, version, updated_by, updated_at
           from chisabot_bot_avatars where agent_id in (${inList(agentIds)})`,
      );
      if (avatars.length) data.chisabot_bot_avatars = avatars;
    }

    const pages = await safeRows<{ id: string }>(
      client,
      `select id from chisabot_pages where owner_user_id = $1`,
      [userId],
    );
    const pageIds = pages.map((row) => row.id);
    if (pageIds.length) {
      const versions = await safeRows(
        client,
        `select * from chisabot_page_versions where page_id in (${inList(pageIds)})`,
      );
      if (versions.length) data.chisabot_page_versions = versions;
    }

    const threads = await safeRows<{ id: string }>(
      client,
      `select id from chisabot_local_threads where owner_user_id = $1`,
      [userId],
    );
    const threadIds = threads.map((row) => row.id);
    if (threadIds.length) {
      for (const table of [
        "chisabot_thread_inbox_control",
        "chisabot_continuation_guard",
        "chisabot_run_commit_witnesses",
      ]) {
        const rows = await safeRows(
          client,
          `select * from ${quoteIdent(table)} where thread_id in (${inList(threadIds)})`,
        );
        if (rows.length) data[table] = rows;
      }
    }

    const library = await safeRows<{ id: string }>(
      client,
      `select id from panel_library_entries where creator_actor_id = $1`,
      [userId],
    );
    const libraryIds = library.map((row) => row.id);
    if (libraryIds.length) {
      const versions = await safeRows(
        client,
        `select * from panel_library_versions where library_id in (${inList(libraryIds)})`,
      );
      if (versions.length) data.panel_library_versions = versions;
    }
    if (agentIds.length) {
      const instances = await safeRows<{ id: string }>(
        client,
        `select id from bot_panel_instances where bot_id in (${inList(agentIds)})`,
      );
      const instanceIds = instances.map((row) => row.id);
      if (instanceIds.length) {
        const versions = await safeRows(
          client,
          `select * from bot_panel_instance_versions where instance_id in (${inList(instanceIds)})`,
        );
        if (versions.length) data.bot_panel_instance_versions = versions;
      }
    }

    const runs = await safeRows<{ id: string }>(
      client,
      `select id from workflow_runs where owner_user_id = $1`,
      [userId],
    );
    const runIds = runs.map((row) => row.id);
    if (runIds.length) {
      const events = await safeRows(
        client,
        `select * from workflow_run_events where run_id in (${inList(runIds)})`,
      );
      if (events.length) data.workflow_run_events = events;
    }

    const responsibilities = await safeRows<{ id: string }>(
      client,
      `select id from responsibilities where owner_user_id = $1`,
      [userId],
    );
    const responsibilityIds = responsibilities.map((row) => row.id);
    if (responsibilityIds.length) {
      const runs = await safeRows(
        client,
        `select * from responsibility_runs where responsibility_id in (${inList(responsibilityIds)})`,
      );
      if (runs.length) data.responsibility_runs = runs;
    }

    const routines = await safeRows<{ id: string }>(
      client,
      `select id from routines where owner_user_id = $1`,
      [userId],
    );
    const routineIds = routines.map((row) => row.id);
    if (routineIds.length) {
      const runs = await safeRows(
        client,
        `select * from routine_runs where routine_id in (${inList(routineIds)})`,
      );
      if (runs.length) data.routine_runs = runs;
    }

    const skillIds = await safeRows<{ id: string }>(
      client,
      `select id from skills where owner_user_id = $1`,
      [userId],
    );
    const ownedSkillIds = skillIds.map((row) => row.id);
    if (ownedSkillIds.length) {
      const tools = await safeRows(
        client,
        `select * from skill_tools where skill_id in (${inList(ownedSkillIds)})`,
      );
      if (tools.length) data.skill_tools = tools;
    }

    return {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      user,
      data,
      notes,
    };
  } finally {
    client.release();
  }
}

export type AccountDeleteResult = {
  deleted: Record<string, number>;
  retainedAuditEvents: number;
};

export async function deleteAccountData(
  database: Database,
  userId: string,
): Promise<AccountDeleteResult> {
  const discovery = (await database.$client.reserve()) as unknown as Reserved;
  let agentIds: string[] = [];
  let skillSlugs: string[] = [];
  let threadIds: string[] = [];
  let connectionIds: string[] = [];
  let fileIds: string[] = [];
  let attachmentIds: string[] = [];
  let pageIds: string[] = [];
  let libraryIds: string[] = [];
  let instanceIds: string[] = [];
  let credentialIds: string[] = [];
  try {
    const ownedAgents = await safeRows<{ agent_id: string }>(
      discovery,
      "select agent_id from agent_profiles where owner_user_id = $1",
      [userId],
    );
    agentIds = ownedAgents.map((row) => row.agent_id);
    const ownedSkills = await safeRows<{ slug: string }>(
      discovery,
      "select slug from skills where owner_user_id = $1",
      [userId],
    );
    skillSlugs = ownedSkills.map((row) => row.slug);
    const ownedThreads = await safeRows<{ id: string }>(
      discovery,
      "select id from chisabot_local_threads where owner_user_id = $1",
      [userId],
    );
    threadIds = ownedThreads.map((row) => row.id);
    const ownedConnections = await safeRows<{ id: string }>(
      discovery,
      "select id from chisabot_im_connections where owner_user_id = $1",
      [userId],
    );
    connectionIds = ownedConnections.map((row) => row.id);
    const ownedFiles = await safeRows<{ id: string }>(
      discovery,
      "select id from chisabot_chat_files where owner_user_id = $1",
      [userId],
    );
    fileIds = ownedFiles.map((row) => row.id);
    const ownedAttachments = await safeRows<{ id: string }>(
      discovery,
      "select id from attachments where uploaded_by = $1",
      [userId],
    );
    attachmentIds = ownedAttachments.map((row) => row.id);
    const ownedPages = await safeRows<{ id: string }>(
      discovery,
      "select id from chisabot_pages where owner_user_id = $1",
      [userId],
    );
    pageIds = ownedPages.map((row) => row.id);
    const ownedLibrary = await safeRows<{ id: string }>(
      discovery,
      "select id from panel_library_entries where creator_actor_id = $1",
      [userId],
    );
    libraryIds = ownedLibrary.map((row) => row.id);
    if (agentIds.length) {
      const ownedInstances = await safeRows<{ id: string }>(
        discovery,
        `select id from bot_panel_instances where bot_id in (${inList(agentIds)})`,
      );
      instanceIds = ownedInstances.map((row) => row.id);
    }
    const credentialRows = await safeRows<{ id: string }>(
      discovery,
      `select id from credentials
        where (kind = 'mcp_user_token' and key_id = $1)
           or id in (select credential_id from mcp_servers where added_by = $1)
           or id in (select credential_id from mcp_user_credentials where user_id = $1)
           or id in (select credential_id from responsibility_source_bindings where owner_user_id = $1)
           or id in (select credential_id from responsibility_triggers where owner_user_id = $1)`,
      [userId],
    );
    credentialIds = credentialRows.map((row) => row.id);
  } finally {
    discovery.release();
  }

  return await database.$client.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    const deleted: Record<string, number> = {};
    const add = (key: string, count: number) => {
      if (count > 0) deleted[key] = (deleted[key] ?? 0) + count;
    };
    let savepointCounter = 0;
    const exec = async (key: string, query: string, params: unknown[] = []) => {
      const savepoint = `sp_exec_${savepointCounter++}`;
      try {
        await tx.unsafe(`savepoint ${savepoint}`);
        const result = await tx.unsafe(query, params);
        await tx.unsafe(`release savepoint ${savepoint}`);
        add(key, Number(result.count ?? 0));
      } catch {
        await tx.unsafe(`rollback to savepoint ${savepoint}`);
        await tx.unsafe(`release savepoint ${savepoint}`);
      }
    };

    if (instanceIds.length) {
      await exec(
        "panel_drafts",
        `delete from panel_drafts where actor_id = $1 or target_instance_id in (${inList(instanceIds)})`,
        [userId],
      );
    } else {
      await exec("panel_drafts", "delete from panel_drafts where actor_id = $1", [userId]);
    }
    await exec("panel_authoring_sessions", "delete from panel_authoring_sessions where actor_id = $1", [userId]);
    if (instanceIds.length) {
      for (const table of ["panel_states", "panel_task_requests", "panel_capability_grants"]) {
        await exec(
          table,
          `delete from ${quoteIdent(table)} where actor_id = $1 or instance_id in (${inList(instanceIds)})`,
          [userId],
        );
      }
      await exec(
        "bot_panel_instance_versions",
        `delete from bot_panel_instance_versions where instance_id in (${inList(instanceIds)})`,
      );
      await exec(
        "bot_panel_instances",
        `delete from bot_panel_instances where id in (${inList(instanceIds)})`,
      );
    } else {
      for (const table of ["panel_states", "panel_task_requests", "panel_capability_grants"]) {
        await exec(table, `delete from ${quoteIdent(table)} where actor_id = $1`, [userId]);
      }
    }
    await exec("panel_operations", "delete from panel_operations where actor_id = $1", [userId]);
    if (libraryIds.length) {
      await exec(
        "panel_library_versions",
        `delete from panel_library_versions where library_id in (${inList(libraryIds)})`,
      );
    }
    await exec("panel_library_entries", "delete from panel_library_entries where creator_actor_id = $1", [userId]);

    if (connectionIds.length) {
      await exec(
        "chisabot_im_chats",
        `delete from chisabot_im_chats where connection_id in (${inList(connectionIds)})`,
      );
      await exec(
        "chisabot_im_logs",
        `delete from chisabot_im_logs where connection_id in (${inList(connectionIds)})`,
      );
    }
    if (fileIds.length || attachmentIds.length) {
      await exec(
        "chisabot_image_descriptions",
        `delete from chisabot_image_descriptions
          where file_id in (${inList(fileIds)}) or attachment_id in (${inList(attachmentIds)})`,
      );
    }
    if (skillSlugs.length) {
      for (const table of ["chisabot_skill_revisions", "chisabot_skill_heads", "chisabot_skill_files"]) {
        await exec(table, `delete from ${quoteIdent(table)} where skill_slug in (${inList(skillSlugs)})`);
      }
    }
    if (agentIds.length) {
      await exec(
        "chisabot_bot_avatars",
        `delete from chisabot_bot_avatars where agent_id in (${inList(agentIds)})`,
      );
    }
    if (pageIds.length) {
      await exec(
        "chisabot_page_versions",
        `delete from chisabot_page_versions where page_id in (${inList(pageIds)})`,
      );
    }
    if (threadIds.length) {
      for (const table of [
        "chisabot_thread_inbox_control",
        "chisabot_continuation_guard",
        "chisabot_run_commit_witnesses",
      ]) {
        await exec(table, `delete from ${quoteIdent(table)} where thread_id in (${inList(threadIds)})`);
      }
    }
    if (credentialIds.length) {
      await exec(
        "mcp_oauth_leases",
        `delete from mcp_oauth_leases where credential_id in (${inList(credentialIds)})`,
      );
    }
    await exec("mcp_user_credentials", "delete from mcp_user_credentials where user_id = $1", [userId]);
    await exec("mcp_servers", "delete from mcp_servers where added_by = $1", [userId]);
    if (agentIds.length) {
      await exec("agents", `delete from agents where id in (${inList(agentIds)})`);
    }

    const columns = await tableColumns(tx);
    const tables = ownedTables(columns, DELETE_EXCLUDED);
    const pending = new Map(tables.map((entry) => [entry.table, entry.columns]));
    for (let pass = 0; pass < 8 && pending.size; pass += 1) {
      let progressed = false;
      for (const [table, owners] of [...pending]) {
        const where = owners.map((col) => `${quoteIdent(col)} = $1`).join(" or ");
        const savepoint = `sp_${pass}_${pending.size}`;
        try {
          await tx.unsafe(`savepoint ${savepoint}`);
          const result = await tx.unsafe(
            `delete from ${quoteIdent(table)} where ${where}`,
            [userId],
          );
          await tx.unsafe(`release savepoint ${savepoint}`);
          add(table, Number(result.count ?? 0));
          pending.delete(table);
          progressed = true;
        } catch {
          await tx.unsafe(`rollback to savepoint ${savepoint}`);
          await tx.unsafe(`release savepoint ${savepoint}`);
        }
      }
      if (!progressed) break;
    }

    if (credentialIds.length) {
      await exec(
        "credentials",
        `delete from credentials c
          where c.id in (${inList(credentialIds)})
            and not exists (select 1 from mcp_servers s where s.credential_id = c.id)
            and not exists (select 1 from mcp_user_credentials u where u.credential_id = c.id)
            and not exists (select 1 from responsibility_source_bindings b where b.credential_id = c.id)
            and not exists (select 1 from responsibility_triggers t where t.credential_id = c.id)`,
      );
    }

    await exec("users", "delete from users where id = $1", [userId]);

    const audit = await safeRows<{ count: number }>(
      tx,
      "select count(*)::int as count from audit_events where actor_user_id = $1",
      [userId],
    );
    return {
      deleted,
      retainedAuditEvents: Number(audit[0]?.count ?? 0),
    };
  });
}
