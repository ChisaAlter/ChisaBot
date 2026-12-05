"use strict";

const crypto = require("node:crypto");
const { redactDeployLog } = require("./ssh-deployer");

function resolveFetch(fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== "function") {
    throw new Error("当前运行环境缺少 fetch 实现");
  }
  return fn;
}

function normalizeOrigin(raw, label) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`缺少有效的${label}地址`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label}地址格式无效：${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label}必须使用 http:// 或 https:// 协议`);
  }
  return parsed.origin;
}

async function readErrorMessage(response, fallback) {
  try {
    const text = await response.text();
    if (!text) return `${fallback}（HTTP ${response.status}）`;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim();
      }
      if (
        parsed &&
        typeof parsed.message === "string" &&
        parsed.message.trim()
      ) {
        return parsed.message.trim();
      }
    } catch {
      // fall through to plain text
    }
    return `${fallback}（HTTP ${response.status}：${text.slice(0, 160)}）`;
  } catch {
    return `${fallback}（HTTP ${response.status}）`;
  }
}

function buildDeterministicImportId(botId, packageDigest) {
  const hash = crypto
    .createHash("sha256")
    .update(`chisabot-migrate:${String(botId)}:${String(packageDigest)}`)
    .digest("hex")
    .slice(0, 32);
  return `mig_${hash}`;
}

function collectAuthSecrets(...values) {
  const out = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    out.push(trimmed);
    if (/^Bearer\s+/i.test(trimmed)) {
      const token = trimmed.replace(/^Bearer\s+/i, "").trim();
      if (token) out.push(token);
    }
    for (const part of trimmed.split(";")) {
      const eq = part.indexOf("=");
      if (eq !== -1) {
        const val = part.slice(eq + 1).trim();
        if (val) out.push(val);
      }
    }
  }
  return out;
}

/**
 * Fetches the migration inventory summary from the embedded local ChisaBot server.
 */
async function fetchLocalMigrationSummary({
  localOrigin,
  localToken = "",
  fetchImpl,
} = {}) {
  const fetchFn = resolveFetch(fetchImpl);
  const origin = normalizeOrigin(localOrigin, "本地服务");
  const authSecrets = collectAuthSecrets(localToken);
  const headers = {
    Accept: "application/json",
    Origin: origin,
  };
  if (typeof localToken === "string" && localToken.trim()) {
    headers["X-ChisaBot-Local-Token"] = localToken.trim();
  }

  let response;
  try {
    response = await fetchFn(`${origin}/api/local/migration/summary`, {
      method: "GET",
      headers,
    });
  } catch (err) {
    throw new Error(
      redactDeployLog(
        err instanceof Error ? err.message : String(err),
        authSecrets,
      ),
    );
  }
  if (!response.ok) {
    const msg = await readErrorMessage(response, "无法读取本地迁移清单");
    throw new Error(redactDeployLog(msg, authSecrets));
  }
  return response.json();
}

async function fetchInstructionsWithFallback(fetchFn, origin, headers) {
  const paths = ["/api/settings/instructions", "/api/user-instructions"];
  let lastRes = null;
  for (const route of paths) {
    const res = await fetchFn(`${origin}${route}`, {
      method: "GET",
      headers,
    });
    if (res.status !== 404) {
      return res;
    }
    lastRes = res;
  }
  return lastRes;
}

async function putInstructionsWithFallback(fetchFn, origin, headers, body) {
  const paths = ["/api/settings/instructions", "/api/user-instructions"];
  let lastRes = null;
  for (const route of paths) {
    const res = await fetchFn(`${origin}${route}`, {
      method: "PUT",
      headers,
      body,
    });
    if (res.status !== 404) {
      return res;
    }
    lastRes = res;
  }
  return lastRes;
}

function buildModelPutPayload(connection) {
  if (!connection || typeof connection !== "object") {
    throw new Error("本地服务未返回有效的模型配置");
  }
  const useApiKey = connection.useApiKey !== false;
  const payload = {
    provider: connection.provider,
    model: connection.model,
    baseUrl: connection.baseUrl,
    useApiKey,
  };
  if (
    useApiKey &&
    typeof connection.apiKey === "string" &&
    connection.apiKey.trim()
  ) {
    payload.apiKey = connection.apiKey.trim();
  }
  if (
    useApiKey &&
    Array.isArray(connection.pooledKeys) &&
    connection.pooledKeys.length > 0
  ) {
    payload.pooledKeys = connection.pooledKeys.map((entry) => ({
      ...(entry && typeof entry.id === "string" && entry.id
        ? { id: entry.id }
        : {}),
      label:
        entry && typeof entry.label === "string" && entry.label.trim()
          ? entry.label.trim()
          : "备选密钥",
      ...(entry && typeof entry.apiKey === "string" && entry.apiKey.trim()
        ? { apiKey: entry.apiKey.trim() }
        : {}),
    }));
  }
  return payload;
}

/**
 * Migrates selected Local Mode configuration and Bots directly in memory from
 * the local embedded ChisaBot server to a cloud VPS ChisaBot instance.
 *
 * Security invariants:
 * - Never writes exported API keys to disk or logs them in progress/error payloads.
 * - Uses deterministic `importId` so retries reuse server sharing checkpoints idempotently.
 * - Individual Bot failures never abort remaining Bots.
 */
async function runLocalToCloudMigration({
  localOrigin,
  localToken = "",
  targetOrigin,
  targetCookieHeader = "",
  targetAuthHeader = "",
  selection = {},
  onProgress,
  fetchImpl,
} = {}) {
  const fetchFn = resolveFetch(fetchImpl);
  const srcOrigin = normalizeOrigin(localOrigin, "本地服务");
  const dstOrigin = normalizeOrigin(targetOrigin, "云端目标服务");
  const baseAuthSecrets = collectAuthSecrets(
    localToken,
    targetCookieHeader,
    targetAuthHeader,
  );

  const botSelections = Array.isArray(selection.bots) ? selection.bots : [];
  const migrateModel = Boolean(selection.migrateModel);
  const migrateInstructions = Boolean(selection.migrateInstructions);
  const total =
    (migrateModel ? 1 : 0) +
    (migrateInstructions ? 1 : 0) +
    botSelections.length;

  let completed = 0;
  let migratedModel = false;
  let migratedInstructions = false;
  const bots = [];
  const errors = [];

  const emitProgress = (event) => {
    if (typeof onProgress !== "function") return;
    try {
      onProgress({
        ...event,
        completed,
        total,
      });
    } catch {
      // never fail migration due to UI progress listener error
    }
  };

  const localHeaders = (extra = {}) => {
    const headers = {
      Origin: srcOrigin,
      ...extra,
    };
    if (typeof localToken === "string" && localToken.trim()) {
      headers["X-ChisaBot-Local-Token"] = localToken.trim();
    }
    return headers;
  };

  const targetHeaders = (extra = {}) => {
    const headers = {
      Origin: dstOrigin,
      ...extra,
    };
    if (typeof targetCookieHeader === "string" && targetCookieHeader.trim()) {
      headers.Cookie = targetCookieHeader.trim();
    }
    if (typeof targetAuthHeader === "string" && targetAuthHeader.trim()) {
      headers.Authorization = targetAuthHeader.trim();
    }
    return headers;
  };

  // ── Step 1: Model settings (in-memory secret transfer) ─────────────────
  if (migrateModel) {
    const label = "迁移模型连接与密钥配置";
    emitProgress({ phase: "model", label, status: "running" });
    const secretValues = [];
    try {
      const exportRes = await fetchFn(
        `${srcOrigin}/api/local/migration/export-model`,
        {
          method: "POST",
          headers: localHeaders({
            "Content-Type": "application/json",
            Accept: "application/json",
          }),
          body: JSON.stringify({ confirmTransferSecrets: true }),
        },
      );
      if (!exportRes.ok) {
        throw new Error(
          await readErrorMessage(exportRes, "无法导出本地模型配置"),
        );
      }
      const exported = await exportRes.json();
      const connection = exported?.connection ?? exported;
      if (typeof connection?.apiKey === "string" && connection.apiKey) {
        secretValues.push(connection.apiKey);
      }
      if (Array.isArray(connection?.pooledKeys)) {
        for (const k of connection.pooledKeys) {
          if (typeof k?.apiKey === "string" && k.apiKey) {
            secretValues.push(k.apiKey);
          }
        }
      }

      const payload = buildModelPutPayload(connection);
      const saveRes = await fetchFn(`${dstOrigin}/api/admin/model-settings`, {
        method: "PUT",
        headers: targetHeaders({
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        body: JSON.stringify(payload),
      });
      if (!saveRes.ok) {
        throw new Error(
          await readErrorMessage(saveRes, "无法写入云端模型配置"),
        );
      }

      migratedModel = true;
      completed += 1;
      emitProgress({ phase: "model", label, status: "done" });
    } catch (err) {
      const safeErr = redactDeployLog(
        err instanceof Error ? err.message : String(err),
        [...baseAuthSecrets, ...secretValues],
      );
      errors.push(`模型配置迁移失败：${safeErr}`);
      completed += 1;
      emitProgress({ phase: "model", label, status: "error", error: safeErr });
    }
  }

  // ── Step 2: Standing user instructions ─────────────────────────────────
  if (migrateInstructions) {
    const label = "迁移全局个人偏好说明";
    emitProgress({ phase: "instructions", label, status: "running" });
    try {
      const getRes = await fetchInstructionsWithFallback(
        fetchFn,
        srcOrigin,
        localHeaders({ Accept: "application/json" }),
      );
      if (!getRes?.ok) {
        throw new Error(
          getRes
            ? await readErrorMessage(getRes, "无法读取本地全局说明")
            : "无法读取本地全局说明",
        );
      }
      const data = await getRes.json();
      const instructions =
        typeof data?.instructions === "string" ? data.instructions : "";

      const putRes = await putInstructionsWithFallback(
        fetchFn,
        dstOrigin,
        targetHeaders({
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        JSON.stringify({ instructions }),
      );
      if (!putRes?.ok) {
        throw new Error(
          putRes
            ? await readErrorMessage(putRes, "无法写入云端全局说明")
            : "无法写入云端全局说明",
        );
      }

      migratedInstructions = true;
      completed += 1;
      emitProgress({ phase: "instructions", label, status: "done" });
    } catch (err) {
      const msg = redactDeployLog(
        err instanceof Error ? err.message : String(err),
        baseAuthSecrets,
      );
      errors.push(`全局说明迁移失败：${msg}`);
      completed += 1;
      emitProgress({
        phase: "instructions",
        label,
        status: "error",
        error: msg,
      });
    }
  }

  // ── Step 3: Per-Bot ZIP export -> preview -> idempotent commit ─────────
  for (const rawItem of botSelections) {
    const item =
      typeof rawItem === "string" ? { botId: rawItem } : rawItem || {};
    const botId = typeof item.botId === "string" ? item.botId.trim() : "";
    const botName =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : botId;
    const label = botName ? `迁移机器人「${botName}」` : "迁移机器人";

    emitProgress({ phase: "bot", itemId: botId, label, status: "running" });

    if (!botId) {
      const msg = "机器人 ID 为空";
      bots.push({ botId: "", ok: false, error: msg });
      errors.push(msg);
      completed += 1;
      emitProgress({
        phase: "bot",
        itemId: "",
        label,
        status: "error",
        error: msg,
      });
      continue;
    }

    try {
      const exportBody = { botId };
      if (Array.isArray(item.selectedSkillSlugs)) {
        exportBody.selectedSkillSlugs = item.selectedSkillSlugs;
      }
      if (Array.isArray(item.selectedScheduleIndices)) {
        exportBody.selectedScheduleIndices = item.selectedScheduleIndices;
      }
      if (Array.isArray(item.selectedMemoryIndices)) {
        exportBody.selectedMemoryIndices = item.selectedMemoryIndices;
      }

      // 3a) Export recipe ZIP from local server
      const exportRes = await fetchFn(`${srcOrigin}/api/sharing/export/zip`, {
        method: "POST",
        headers: localHeaders({
          "Content-Type": "application/json",
          Accept: "application/zip, application/octet-stream",
        }),
        body: JSON.stringify(exportBody),
      });
      if (!exportRes.ok) {
        throw new Error(
          await readErrorMessage(exportRes, `导出机器人 ${botName} 配方失败`),
        );
      }
      const zipBytes = Buffer.from(await exportRes.arrayBuffer());
      if (zipBytes.length === 0) {
        throw new Error("导出的配方 ZIP 为空");
      }
      const zipBase64 = zipBytes.toString("base64");
      const headerDigest =
        exportRes.headers && typeof exportRes.headers.get === "function"
          ? exportRes.headers.get("x-share-package-digest") || ""
          : "";

      // 3b) Preview import on target server
      const previewRes = await fetchFn(
        `${dstOrigin}/api/sharing/import/preview`,
        {
          method: "POST",
          headers: targetHeaders({
            "Content-Type": "application/json",
            Accept: "application/json",
          }),
          body: JSON.stringify({ zipBase64 }),
        },
      );
      if (!previewRes.ok) {
        throw new Error(
          await readErrorMessage(previewRes, `云端预览机器人 ${botName} 失败`),
        );
      }
      const previewPayload = await previewRes.json();
      const preview = previewPayload?.preview ?? previewPayload;
      if (preview?.blocked) {
        const reasons = Array.isArray(preview.safetyFindings)
          ? preview.safetyFindings
              .filter((f) => f && f.severity === "block")
              .map((f) => f.message)
              .filter(Boolean)
              .join("；")
          : "";
        throw new Error(
          reasons
            ? `安全扫描拦截：${reasons}`
            : "配方包触发安全扫描拦截，无法导入",
        );
      }

      const packageDigest =
        (typeof preview?.packageDigest === "string" &&
          preview.packageDigest.trim()) ||
        headerDigest.trim() ||
        crypto.createHash("sha256").update(zipBytes).digest("hex");

      const importId = buildDeterministicImportId(botId, packageDigest);

      // Only commit memories that the user explicitly opted into during export
      let commitMemoryIndices = [];
      if (
        Array.isArray(item.selectedMemoryIndices) &&
        item.selectedMemoryIndices.length > 0
      ) {
        if (Array.isArray(preview?.candidateMemories)) {
          commitMemoryIndices = preview.candidateMemories.map((entry, idx) =>
            Number.isInteger(entry?.index) ? entry.index : idx,
          );
        } else {
          commitMemoryIndices = [...item.selectedMemoryIndices];
        }
      }

      // 3c) Commit idempotently on target server
      const commitBody = {
        zipBase64,
        importId,
        selectedMemoryIndices: commitMemoryIndices,
      };
      if (/^[0-9a-fA-F]{64}$/.test(packageDigest)) {
        commitBody.packageDigest = packageDigest;
      }

      const commitRes = await fetchFn(
        `${dstOrigin}/api/sharing/import/commit`,
        {
          method: "POST",
          headers: targetHeaders({
            "Content-Type": "application/json",
            Accept: "application/json",
          }),
          body: JSON.stringify(commitBody),
        },
      );
      if (!commitRes.ok) {
        throw new Error(
          await readErrorMessage(commitRes, `云端导入机器人 ${botName} 失败`),
        );
      }
      const commitPayload = await commitRes.json();
      const result = commitPayload?.result ?? commitPayload;
      const importedBotId =
        result?.bot?.id || result?.checkpoint?.createdBotId || "";

      bots.push({
        botId,
        ok: true,
        ...(importedBotId ? { importedBotId } : {}),
      });
      completed += 1;
      emitProgress({ phase: "bot", itemId: botId, label, status: "done" });
    } catch (err) {
      const msg = redactDeployLog(
        err instanceof Error ? err.message : String(err),
        baseAuthSecrets,
      );
      bots.push({ botId, ok: false, error: msg });
      errors.push(`机器人 ${botName} 迁移失败：${msg}`);
      completed += 1;
      emitProgress({
        phase: "bot",
        itemId: botId,
        label,
        status: "error",
        error: msg,
      });
    }
  }

  return {
    ok: errors.length === 0,
    migratedModel,
    migratedInstructions,
    bots,
    errors,
  };
}

module.exports = {
  buildDeterministicImportId,
  fetchLocalMigrationSummary,
  runLocalToCloudMigration,
};
