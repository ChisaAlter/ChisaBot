import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { agentApiPath } from "@/lib/agents/queries";
import type { AuthenticatedUser } from "@/lib/auth/keys";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { ClientError, client } from "@/lib/client";
import { composerKeys } from "@/lib/composer/queries";
import {
  modelCatalogQueryOptions,
  modelSelectionKeys,
} from "@/lib/model-selection/queries";
import { notifyModelSelectionChanged } from "@/lib/model-selection/sync";
import {
  getDesktopNotificationsEnabled,
  getNotificationExcerptEnabled,
  setDesktopNotificationsEnabled,
  setNotificationExcerptEnabled,
} from "@/lib/notifications/preferences";
import { getPrivacyMask } from "@/lib/privacy-mask";
import { scenarioRoutingKeys } from "@/lib/scenario-routing/queries";
import { primaryAgentKeys, settingsKeys } from "@/lib/settings/queries";
import {
  SETTING_DEFINITIONS,
  type SettingKey,
} from "../../../../shared/json-render/setting-keys";
import {
  defaultScenarioRoute,
  type ModelScenarioRoutingConfig,
  type ScenarioRoute,
} from "../../../../shared/model-scenario-routing";
import {
  filterActiveCatalogModels,
  type ModelCatalog,
} from "../../../../shared/model-selection";
import { toChineseActionError } from "./action-errors";

export type UpdateSettingContext = {
  queryClient: QueryClient;
  currentAgentId?: string;
  /** 测试或宿主显式指定 admin 结果；未传时从 currentUserQueryOptions 缓存/接口解析。 */
  actorIsAdmin?: boolean;
  /** 当前运行时连接协议（若调用方已知）；非 openai 时 visionScenarioModel 拒绝并引导 agentModel。 */
  connectionProvider?: string;
};

type PrefsRecord = Record<string, unknown>;

const settingKeySchema = z.enum(
  Object.keys(SETTING_DEFINITIONS) as [SettingKey, ...SettingKey[]],
);

function isAdminUser(user: AuthenticatedUser | null | undefined): boolean {
  if (!user) return false;
  if (Array.isArray(user.permissions))
    return user.permissions.includes("admin.access");
  if (user.orgRole) return user.orgRole === "owner" || user.orgRole === "admin";
  return user.role === "admin";
}

async function resolveIsAdmin(ctx: UpdateSettingContext): Promise<boolean> {
  if (typeof ctx.actorIsAdmin === "boolean") return ctx.actorIsAdmin;
  try {
    const user = await ctx.queryClient.fetchQuery(currentUserQueryOptions());
    return isAdminUser(user);
  } catch {
    return false;
  }
}

async function readJsonResponse(
  path: string,
  fallback: string,
  options?: { method?: string; body?: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const response = await client(path, {
    method: options?.method,
    body: options?.body,
    fallback,
    cache: options?.method ? undefined : "no-store",
  });
  const body = (await response.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ClientError(fallback, response.status);
  }
  return body as Record<string, unknown>;
}

async function readPreferences(signal?: AbortSignal): Promise<PrefsRecord> {
  const result = await client<PrefsRecord>(
    "/api/settings/preferences",
    "preferences",
    {
      fallback: "无法读取偏好设置。",
      cache: "no-store",
      signal,
    },
  );
  return result ?? {};
}

function extractScenarioConfig(
  body: Record<string, unknown>,
): ModelScenarioRoutingConfig {
  const nested = body.config;
  const candidate =
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : body;
  const scenarios =
    candidate.scenarios &&
    typeof candidate.scenarios === "object" &&
    !Array.isArray(candidate.scenarios)
      ? (candidate.scenarios as ModelScenarioRoutingConfig["scenarios"])
      : {};
  return {
    ...(candidate as unknown as ModelScenarioRoutingConfig),
    version: 1,
    scenarios,
  };
}

/**
 * 写入 + 真实回读核对（=== 目标值才成功）。
 * 写入抛错（如超时但服务端可能已提交）时，先真实回读兜底一次：等于目标值则收敛成功，否则报中文错误。
 */
async function saveAndVerify<T>(
  save: () => Promise<unknown>,
  readBack: () => Promise<T>,
  expected: T,
  writeFallback: string,
): Promise<T> {
  let writeError: unknown;
  let writeFailed = false;
  try {
    await save();
  } catch (error) {
    writeFailed = true;
    writeError = error;
  }
  if (writeFailed) {
    try {
      const reconciled = await readBack();
      if (reconciled === expected) return reconciled;
    } catch {
      // 回读也失败时报告原写入错误的中文映射。
    }
    throw toChineseActionError(writeError, writeFallback);
  }
  let actual: T;
  try {
    actual = await readBack();
  } catch (error) {
    throw toChineseActionError(error, "保存后回读失败，请重试。");
  }
  if (actual !== expected) {
    throw new Error("保存后回读不一致，请重试。");
  }
  return actual;
}

async function assertModelInCatalog(
  ctx: UpdateSettingContext,
  modelId: string,
): Promise<void> {
  let catalog: ModelCatalog;
  try {
    catalog = await ctx.queryClient.fetchQuery(modelCatalogQueryOptions());
  } catch (error) {
    throw toChineseActionError(error, "无法加载可用模型目录，请稍后重试。");
  }
  const active = filterActiveCatalogModels(catalog);
  if (!active.some((entry) => entry.id === modelId)) {
    throw new Error("所选模型不在当前可用模型列表中，请重新选择。");
  }
}

/**
 * `update_setting` 唯一执行器（冻结契约 12 项白名单）。
 * 绝不调用 conversation.ask、绝不发聊天消息或触发模型回合；返回 { value } 供 onSuccess 原地反馈。
 */
export async function executeUpdateSetting(
  params: Record<string, unknown>,
  ctx: UpdateSettingContext,
): Promise<{ value: unknown }> {
  const keyParsed = settingKeySchema.safeParse(params.settingKey);
  if (!keyParsed.success) {
    throw new Error("这项设置不在允许修改的白名单内，未做任何更改。");
  }
  const key: SettingKey = keyParsed.data;
  const def = SETTING_DEFINITIONS[key];
  const valueParsed = def.valueSchema.safeParse(params.value);
  if (!valueParsed.success) {
    throw new Error("设置值格式不正确，请检查后再试。");
  }
  const value = valueParsed.data;
  const queryClient = ctx.queryClient;

  if (def.adminOnly) {
    const admin = await resolveIsAdmin(ctx);
    if (!admin) {
      throw new Error(
        "识图模型场景路由仅管理员可修改，请改用切换当前机器人模型。",
      );
    }
  }

  switch (key) {
    case "busySendMode":
    case "notificationFrequency":
    case "notificationSound":
    case "messageListEmphasis":
    case "continueUnfinishedWork":
    case "mainBotId": {
      const target: string | boolean | null =
        typeof value === "string"
          ? value
          : typeof value === "boolean"
            ? value
            : null;
      await saveAndVerify(
        () =>
          client("/api/settings/preferences", {
            method: "PATCH",
            body: { [key]: target },
            fallback: "保存偏好失败，请重试。",
          }),
        async () => (await readPreferences())[key],
        target,
        "保存偏好失败，请稍后重试。",
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: settingsKeys.all }),
        queryClient.invalidateQueries({
          queryKey: primaryAgentKeys.all,
        }),
      ]);
      return { value: target };
    }
    case "primaryAgentId": {
      if (typeof value !== "string")
        throw new Error("设置值格式不正确，请检查后再试。");
      await saveAndVerify(
        () =>
          client("/api/settings/primary-agent", {
            method: "PUT",
            body: { agentId: value },
            fallback: "保存主 Agent 失败，请重试。",
          }),
        async () =>
          (
            await readJsonResponse(
              "/api/settings/primary-agent",
              "无法读取主 Agent 设置。",
            )
          ).configuredAgentId as string | null,
        value,
        "保存主 Agent 失败，请稍后重试。",
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: primaryAgentKeys.all,
        }),
        queryClient.invalidateQueries({ queryKey: settingsKeys.all }),
      ]);
      return { value };
    }
    case "agentModel": {
      if (typeof value !== "string")
        throw new Error("设置值格式不正确，请检查后再试。");
      const agentId = ctx.currentAgentId;
      if (!agentId) {
        throw new Error(
          "找不到当前机器人，请先进入具体机器人的对话再修改模型。",
        );
      }
      await assertModelInCatalog(ctx, value);
      const path = `${agentApiPath(agentId)}/model`;
      await saveAndVerify(
        () =>
          client(path, {
            method: "PUT",
            body: { model: value },
            fallback: "保存模型失败，请重试。",
          }),
        async () =>
          (await readJsonResponse(path, "无法读取模型设置。")).model as
            | string
            | null,
        value,
        "保存模型失败，请稍后重试。",
      );
      await queryClient.invalidateQueries({
        queryKey: modelSelectionKeys.agent(agentId),
      });
      notifyModelSelectionChanged(agentId);
      return { value };
    }
    case "visionScenarioModel": {
      if (typeof value !== "string")
        throw new Error("设置值格式不正确，请检查后再试。");
      await assertModelInCatalog(ctx, value);
      if (
        typeof ctx.connectionProvider === "string" &&
        ctx.connectionProvider !== "openai"
      ) {
        throw new Error(
          "当前模型连接协议不支持场景识图配置，请改用切换当前机器人模型。",
        );
      }
      const path = "/api/admin/scenario-routing";
      await saveAndVerify(
        async () => {
          const current = extractScenarioConfig(
            await readJsonResponse(path, "无法读取场景路由配置。"),
          );
          const prevVision: ScenarioRoute =
            current.scenarios.vision ?? defaultScenarioRoute();
          const next: ModelScenarioRoutingConfig = {
            ...current,
            version: 1,
            scenarios: {
              ...current.scenarios,
              vision: {
                ...defaultScenarioRoute(),
                ...prevVision,
                model: value,
              },
            },
          };
          await client(path, {
            method: "PUT",
            body: next as unknown as Record<string, unknown>,
            fallback: "保存识图模型失败，请重试。",
          });
        },
        async () =>
          extractScenarioConfig(
            await readJsonResponse(path, "无法读取场景路由配置。"),
          ).scenarios.vision?.model ?? "",
        value,
        "保存识图模型失败，请稍后重试。",
      );
      await queryClient.invalidateQueries({
        queryKey: scenarioRoutingKeys.all,
      });
      return { value };
    }
    case "composerEnabled": {
      if (typeof value !== "boolean")
        throw new Error("设置值格式不正确，请检查后再试。");
      await saveAndVerify(
        () =>
          client("/api/composer/settings", {
            method: "PUT",
            body: { enabled: value },
            fallback: "保存输入辅助设置失败，请重试。",
          }),
        async () => {
          const body = await readJsonResponse(
            "/api/composer/settings",
            "无法读取输入辅助设置。",
          );
          const settings = body.settings;
          const settingsObj =
            settings && typeof settings === "object" && !Array.isArray(settings)
              ? (settings as Record<string, unknown>)
              : undefined;
          return (settingsObj?.enabled ?? body.enabled) as boolean | undefined;
        },
        value,
        "保存输入辅助设置失败，请稍后重试。",
      );
      await queryClient.invalidateQueries({
        queryKey: composerKeys.settings(),
      });
      return { value };
    }
    case "desktopNotificationsEnabled": {
      if (typeof value !== "boolean")
        throw new Error("设置值格式不正确，请检查后再试。");
      const actual = await saveAndVerify(
        () => {
          setDesktopNotificationsEnabled(value);
          return Promise.resolve();
        },
        () => Promise.resolve(getDesktopNotificationsEnabled()),
        value,
        "本地通知偏好保存失败。",
      );
      if (
        actual &&
        typeof window !== "undefined" &&
        "Notification" in window &&
        window.Notification.permission === "denied"
      ) {
        throw new Error(
          "已记下开启偏好，但浏览器已拦截系统通知；请到浏览器站点设置放行后才会收到通知。",
        );
      }
      return { value: actual };
    }
    case "notificationExcerptEnabled": {
      if (typeof value !== "boolean")
        throw new Error("设置值格式不正确，请检查后再试。");
      const actual = await saveAndVerify(
        () => {
          setNotificationExcerptEnabled(value);
          return Promise.resolve();
        },
        () => Promise.resolve(getNotificationExcerptEnabled()),
        value,
        "本地通知摘要偏好保存失败。",
      );
      if (actual && getPrivacyMask()) {
        throw new Error(
          "已记下显示摘要偏好，但当前隐私遮罩已开启，通知内容仍会被隐藏。",
        );
      }
      return { value: actual };
    }
    default: {
      const _exhaustive: never = key;
      throw new Error("这项设置不在允许修改的白名单内。");
    }
  }
}
