import { posix } from "node:path";
import {
  type AppConfigField,
  type AppOAuthSpec,
  type AppPackageFile,
  type AppPackageFilePreview,
  type AppPackageValidationIssue,
  type AppPackageValidationResult,
  type AppRuntimeSpec,
  type AppSkillEntry,
  CHISABOT_APP_FORMAT,
  type ChisaAppPackage,
  DEFAULT_APP_MEMORY_LIMIT_MB,
  DEFAULT_APP_TIMEOUT_MS,
  MAX_APP_CONFIG_FIELDS,
  MAX_APP_ICON_BYTES,
  MAX_APP_MEMORY_LIMIT_MB,
  MAX_APP_NETWORK_ORIGINS,
  MAX_APP_PACKAGE_BYTES,
  MAX_APP_PACKAGE_FILES,
  MAX_APP_SINGLE_FILE_BYTES,
  MAX_APP_SKILLS,
  MAX_APP_TIMEOUT_MS,
  MIN_APP_MEMORY_LIMIT_MB,
  MIN_APP_TIMEOUT_MS,
} from "../../../shared/app-packages";
import { isRecordObject } from "../../../shared/record-guards";
import { validateAvatarImage } from "../bot-avatars/validate-image";
import { sha256Hex } from "../lib/runtime-helpers";
import {
  APP_ID_RE,
  CONFIG_KEY_RE,
  checkEmbeddedSecretsInText,
  computePackageDigest,
  FORBIDDEN_HEADER_NAMES,
  FORBIDDEN_OAUTH_SECRET_KEYS,
  HEADER_NAME_RE,
  isReservedConfigKey,
  MAX_PREVIEW_CHARS,
  normalizeLocalizedText,
  RESERVED_APP_IDS,
  RESERVED_OAUTH_PARAMS,
  SEMVER_RE,
  TOOL_NAME_RE,
  validateHttpsPublicUrl,
  validateSafePackagePath,
} from "./app-package-format";

export {
  APP_ID_RE,
  AppPackageError,
  CONFIG_KEY_RE,
  checkEmbeddedSecretsInText,
  computePackageDigest,
  FORBIDDEN_HEADER_NAMES,
  FORBIDDEN_OAUTH_SECRET_KEYS,
  HEADER_NAME_RE,
  isReservedConfigKey,
  MAX_CONFIG_VALUE_LENGTH,
  MAX_PREVIEW_CHARS,
  normalizeLocalizedText,
  OAUTH_REFRESH_SKEW_MS,
  RESERVED_APP_IDS,
  RESERVED_OAUTH_PARAMS,
  SEMVER_RE,
  TOOL_NAME_RE,
  validateHttpsPublicUrl,
  validateSafePackagePath,
} from "./app-package-format";

export function validateChisaAppPackage(
  raw: unknown,
): AppPackageValidationResult {
  const issues: AppPackageValidationIssue[] = [];
  const warnings: AppPackageValidationIssue[] = [];

  if (!isRecordObject(raw)) {
    return {
      valid: false,
      errors: [
        {
          path: "$",
          code: "invalid_root",
          message: "应用包必须是 JSON 对象。",
          severity: "error",
        },
      ],
      warnings: [],
      totalBytes: 0,
      fileCount: 0,
    };
  }

  if (raw.format !== CHISABOT_APP_FORMAT) {
    issues.push({
      path: "format",
      code: "unsupported_format",
      message: `应用包 format 必须为 "${CHISABOT_APP_FORMAT}"。`,
      severity: "error",
    });
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!APP_ID_RE.test(id)) {
    issues.push({
      path: "id",
      code: "invalid_id",
      message:
        "应用 id 必须为小写字母开头的 2–48 位 slug（仅允许小写字母、数字与连字符）。",
      severity: "error",
    });
  } else if (RESERVED_APP_IDS.has(id)) {
    issues.push({
      path: "id",
      code: "reserved_id",
      message: `应用 id "${id}" 为系统保留名称。`,
      severity: "error",
    });
  }

  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!SEMVER_RE.test(version) || version.length > 64) {
    issues.push({
      path: "version",
      code: "invalid_version",
      message: "version 必须符合语义化版本（例如 1.0.0）。",
      severity: "error",
    });
  }

  const name = normalizeLocalizedText(raw.name, 100, "name", issues);
  const description = normalizeLocalizedText(
    raw.description,
    2000,
    "description",
    issues,
  );

  const publisher =
    typeof raw.publisher === "string" && raw.publisher.trim()
      ? raw.publisher.trim().slice(0, 100)
      : "Community";
  const license =
    typeof raw.license === "string" && raw.license.trim()
      ? raw.license.trim().slice(0, 100)
      : "UNLICENSED";

  // ── 校验 files ──────────────────────────────────────────────────────────
  const normalizedFiles: AppPackageFile[] = [];
  const fileMap = new Map<string, { file: AppPackageFile; buffer: Buffer }>();
  let totalBytes = 0;

  if (!Array.isArray(raw.files)) {
    issues.push({
      path: "files",
      code: "invalid_files",
      message: "files 必须是数组。",
      severity: "error",
    });
  } else {
    if (raw.files.length > MAX_APP_PACKAGE_FILES) {
      issues.push({
        path: "files",
        code: "too_many_files",
        message: `单包文件数不能超过 ${MAX_APP_PACKAGE_FILES} 个。`,
        severity: "error",
      });
    }
    for (let i = 0; i < raw.files.length; i += 1) {
      const item = raw.files[i];
      if (!isRecordObject(item)) {
        issues.push({
          path: `files[${i}]`,
          code: "invalid_file_entry",
          message: "文件条目必须是对象。",
          severity: "error",
        });
        continue;
      }
      const pathCheck = validateSafePackagePath(item.path);
      if (!pathCheck.ok || !pathCheck.path) {
        issues.push({
          path: `files[${i}].path`,
          code: "unsafe_path",
          message: pathCheck.reason ?? "文件路径不安全。",
          severity: "error",
        });
        continue;
      }
      if (fileMap.has(pathCheck.path)) {
        issues.push({
          path: `files[${i}].path`,
          code: "duplicate_path",
          message: `存在重复的文件路径：${pathCheck.path}`,
          severity: "error",
        });
        continue;
      }
      const encoding = item.encoding;
      if (encoding !== "utf8" && encoding !== "base64") {
        issues.push({
          path: `files[${i}].encoding`,
          code: "invalid_encoding",
          message: "文件 encoding 必须为 utf8 或 base64。",
          severity: "error",
        });
        continue;
      }
      if (typeof item.content !== "string") {
        issues.push({
          path: `files[${i}].content`,
          code: "invalid_content",
          message: "文件 content 必须是字符串。",
          severity: "error",
        });
        continue;
      }
      if (
        encoding === "base64" &&
        !/^[A-Za-z0-9+/]*={0,2}$/.test(item.content.replace(/\s+/g, ""))
      ) {
        issues.push({
          path: `files[${i}].content`,
          code: "invalid_base64",
          message: `文件 ${pathCheck.path} 的 base64 内容格式无效。`,
          severity: "error",
        });
        continue;
      }
      const normalizedContent =
        encoding === "base64" ? item.content.replace(/\s+/g, "") : item.content;
      const buf = Buffer.from(normalizedContent, encoding);
      if (buf.length > MAX_APP_SINGLE_FILE_BYTES) {
        issues.push({
          path: `files[${i}]`,
          code: "file_too_large",
          message: `文件 ${pathCheck.path} 超过单文件上限（1 MiB）。`,
          severity: "error",
        });
        continue;
      }
      totalBytes += buf.length;
      if (encoding === "utf8") {
        checkEmbeddedSecretsInText(normalizedContent, pathCheck.path, issues);
      } else {
        // 对 base64 编码的文本/源码文件同样执行硬编码密钥扫描，防止通过 base64 绕过静态检测
        const ext = posix.extname(pathCheck.path).slice(1).toLowerCase();
        const isKnownBinaryImage = [
          "png",
          "jpg",
          "jpeg",
          "webp",
          "gif",
        ].includes(ext);
        if (!isKnownBinaryImage && !buf.includes(0)) {
          checkEmbeddedSecretsInText(
            buf.toString("utf8"),
            pathCheck.path,
            issues,
          );
        }
      }
      const sha256 = sha256Hex(buf);
      const entry: AppPackageFile = {
        path: pathCheck.path,
        encoding,
        content: normalizedContent,
        bytes: buf.length,
        sha256,
      };
      normalizedFiles.push(entry);
      fileMap.set(pathCheck.path, { file: entry, buffer: buf });
    }
  }

  if (totalBytes > MAX_APP_PACKAGE_BYTES) {
    issues.push({
      path: "files",
      code: "package_too_large",
      message: `应用包总大小（${totalBytes} 字节）超过安全上限（${MAX_APP_PACKAGE_BYTES} 字节 / 2 MiB）。`,
      severity: "error",
    });
  }

  // ── 校验 icon ───────────────────────────────────────────────────────────
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    const iconCheck = validateSafePackagePath(raw.icon);
    if (!iconCheck.ok || !iconCheck.path) {
      issues.push({
        path: "icon",
        code: "invalid_icon_path",
        message: iconCheck.reason ?? "图标路径无效。",
        severity: "error",
      });
    } else {
      const ext = posix.extname(iconCheck.path).slice(1).toLowerCase();
      const iconEntry = fileMap.get(iconCheck.path);
      if (ext === "svg" || !["png", "jpg", "jpeg", "webp"].includes(ext)) {
        issues.push({
          path: "icon",
          code: "invalid_icon_type",
          message: "图标仅允许 PNG、JPEG 或 WebP（禁止 SVG）。",
          severity: "error",
        });
      } else if (!iconEntry) {
        issues.push({
          path: "icon",
          code: "missing_icon_file",
          message: `图标文件 ${iconCheck.path} 不存在于 files 中。`,
          severity: "error",
        });
      } else if (iconEntry.buffer.length > MAX_APP_ICON_BYTES) {
        issues.push({
          path: "icon",
          code: "icon_too_large",
          message: `图标文件超过 ${MAX_APP_ICON_BYTES} 字节上限。`,
          severity: "error",
        });
      } else {
        const imgCheck = validateAvatarImage(iconEntry.buffer);
        if (!imgCheck.ok) {
          issues.push({
            path: "icon",
            code: "invalid_icon_bytes",
            message: `图标二进制校验失败：${imgCheck.reason}`,
            severity: "error",
          });
        } else {
          icon = iconCheck.path;
        }
      }
    }
  }

  // ── 校验 runtime ────────────────────────────────────────────────────────
  let normalizedRuntime: AppRuntimeSpec = { kind: "skills-only" };
  const rawRuntime = raw.runtime;
  if (!isRecordObject(rawRuntime) || typeof rawRuntime.kind !== "string") {
    issues.push({
      path: "runtime",
      code: "invalid_runtime",
      message:
        "runtime 必须声明 kind（node-stdio / remote-mcp / skills-only）。",
      severity: "error",
    });
  } else if (rawRuntime.kind === "node-stdio") {
    const entryCheck = validateSafePackagePath(rawRuntime.entry);
    if (!entryCheck.ok || !entryCheck.path) {
      issues.push({
        path: "runtime.entry",
        code: "invalid_entry",
        message: entryCheck.reason ?? "node-stdio 入口路径无效。",
        severity: "error",
      });
    } else if (!/\.m?js$/.test(entryCheck.path)) {
      issues.push({
        path: "runtime.entry",
        code: "invalid_entry_ext",
        message: "node-stdio 入口文件必须以 .mjs 或 .js 结尾。",
        severity: "error",
      });
    } else {
      const entryFile = fileMap.get(entryCheck.path);
      if (entryFile?.file.encoding !== "utf8") {
        issues.push({
          path: "runtime.entry",
          code: "missing_entry",
          message: `入口文件 ${entryCheck.path} 必须在 files 中且采用 utf8 编码。`,
          severity: "error",
        });
      } else {
        const memRaw = rawRuntime.memoryLimitMb;
        const memoryLimitMb =
          memRaw === undefined
            ? DEFAULT_APP_MEMORY_LIMIT_MB
            : typeof memRaw === "number" &&
                Number.isInteger(memRaw) &&
                memRaw >= MIN_APP_MEMORY_LIMIT_MB &&
                memRaw <= MAX_APP_MEMORY_LIMIT_MB
              ? memRaw
              : (() => {
                  issues.push({
                    path: "runtime.memoryLimitMb",
                    code: "invalid_memory_limit",
                    message: `memoryLimitMb 必须为 ${MIN_APP_MEMORY_LIMIT_MB}–${MAX_APP_MEMORY_LIMIT_MB} 之间的整数。`,
                    severity: "error",
                  });
                  return DEFAULT_APP_MEMORY_LIMIT_MB;
                })();
        const timeoutRaw = rawRuntime.timeoutMs;
        const timeoutMs =
          timeoutRaw === undefined
            ? DEFAULT_APP_TIMEOUT_MS
            : typeof timeoutRaw === "number" &&
                Number.isInteger(timeoutRaw) &&
                timeoutRaw >= MIN_APP_TIMEOUT_MS &&
                timeoutRaw <= MAX_APP_TIMEOUT_MS
              ? timeoutRaw
              : (() => {
                  issues.push({
                    path: "runtime.timeoutMs",
                    code: "invalid_timeout",
                    message: `timeoutMs 必须为 ${MIN_APP_TIMEOUT_MS}–${MAX_APP_TIMEOUT_MS} 之间的整数。`,
                    severity: "error",
                  });
                  return DEFAULT_APP_TIMEOUT_MS;
                })();
        normalizedRuntime = {
          kind: "node-stdio",
          entry: entryCheck.path,
          memoryLimitMb,
          timeoutMs,
        };
      }
    }
  } else if (rawRuntime.kind === "remote-mcp") {
    const validatedUrl = validateHttpsPublicUrl(
      rawRuntime.url,
      "runtime.url",
      issues,
    );
    const transport =
      rawRuntime.transport === undefined
        ? "streamable-http"
        : rawRuntime.transport === "auto" ||
            rawRuntime.transport === "streamable-http" ||
            rawRuntime.transport === "sse"
          ? rawRuntime.transport
          : (() => {
              issues.push({
                path: "runtime.transport",
                code: "invalid_transport",
                message:
                  "remote-mcp transport 仅支持 auto、streamable-http 或 sse。",
                severity: "error",
              });
              return "streamable-http" as const;
            })();
    let customHeaders: string[] | undefined;
    if (rawRuntime.customHeaders !== undefined) {
      if (
        !Array.isArray(rawRuntime.customHeaders) ||
        rawRuntime.customHeaders.length > 16
      ) {
        issues.push({
          path: "runtime.customHeaders",
          code: "invalid_custom_headers",
          message: "customHeaders 必须是长度不超过 16 的 Header 名称数组。",
          severity: "error",
        });
      } else {
        const names: string[] = [];
        for (const h of rawRuntime.customHeaders) {
          if (
            typeof h !== "string" ||
            !HEADER_NAME_RE.test(h.trim()) ||
            FORBIDDEN_HEADER_NAMES.has(h.trim().toLowerCase())
          ) {
            issues.push({
              path: "runtime.customHeaders",
              code: "invalid_header_name",
              message: `非法的自定义 Header 名称：${String(h)}`,
              severity: "error",
            });
          } else {
            names.push(h.trim());
          }
        }
        customHeaders = [...new Set(names)];
      }
    }
    normalizedRuntime = {
      kind: "remote-mcp",
      url: validatedUrl ?? "",
      transport,
      ...(customHeaders && customHeaders.length > 0 ? { customHeaders } : {}),
    };
  } else if (rawRuntime.kind === "skills-only") {
    normalizedRuntime = { kind: "skills-only" };
  } else {
    issues.push({
      path: "runtime.kind",
      code: "unsupported_runtime",
      message: `不支持的 runtime.kind：${rawRuntime.kind}`,
      severity: "error",
    });
  }

  // ── 校验 oauth ──────────────────────────────────────────────────────────
  let normalizedOAuth: AppOAuthSpec | undefined;
  if (raw.oauth !== undefined) {
    if (!isRecordObject(raw.oauth)) {
      issues.push({
        path: "oauth",
        code: "invalid_oauth",
        message: "oauth 必须是对象。",
        severity: "error",
      });
    } else {
      for (const key of Object.keys(raw.oauth)) {
        if (FORBIDDEN_OAUTH_SECRET_KEYS.has(key)) {
          issues.push({
            path: `oauth.${key}`,
            code: "oauth_secret_in_package",
            message: `应用包严禁内嵌凭据字段 oauth.${key}，请由用户在安装后通过 Host 托管配置。`,
            severity: "error",
          });
        }
      }
      if (raw.oauth.type === "oauth2") {
        const authorizationUrl = validateHttpsPublicUrl(
          raw.oauth.authorizationUrl,
          "oauth.authorizationUrl",
          issues,
        );
        const tokenUrl = validateHttpsPublicUrl(
          raw.oauth.tokenUrl,
          "oauth.tokenUrl",
          issues,
        );
        const scopesRaw = raw.oauth.scopes ?? [];
        const scopes: string[] = [];
        if (!Array.isArray(scopesRaw) || scopesRaw.length > 32) {
          issues.push({
            path: "oauth.scopes",
            code: "invalid_scopes",
            message: "oauth.scopes 必须是最多 32 项的字符串数组。",
            severity: "error",
          });
        } else {
          for (const scope of scopesRaw) {
            if (
              typeof scope !== "string" ||
              !scope.trim() ||
              scope.length > 200 ||
              /[\s\r\n\0]/.test(scope.trim())
            ) {
              issues.push({
                path: "oauth.scopes",
                code: "invalid_scope",
                message: `非法 OAuth scope：${String(scope)}`,
                severity: "error",
              });
            } else {
              scopes.push(scope.trim());
            }
          }
        }
        let authorizationParams: Record<string, string> | undefined;
        if (raw.oauth.authorizationParams !== undefined) {
          if (!isRecordObject(raw.oauth.authorizationParams)) {
            issues.push({
              path: "oauth.authorizationParams",
              code: "invalid_auth_params",
              message: "oauth.authorizationParams 必须是键值对象。",
              severity: "error",
            });
          } else {
            authorizationParams = {};
            for (const [k, v] of Object.entries(
              raw.oauth.authorizationParams,
            )) {
              if (RESERVED_OAUTH_PARAMS.has(k)) {
                issues.push({
                  path: `oauth.authorizationParams.${k}`,
                  code: "reserved_oauth_param",
                  message: `oauth.authorizationParams 禁止覆盖安全参数 ${k}。`,
                  severity: "error",
                });
              } else if (typeof v !== "string" || v.length > 256) {
                issues.push({
                  path: `oauth.authorizationParams.${k}`,
                  code: "invalid_auth_param_value",
                  message: `oauth.authorizationParams.${k} 必须为不超过 256 字符的字符串。`,
                  severity: "error",
                });
              } else {
                authorizationParams[k] = v;
              }
            }
          }
        }
        const clientId =
          typeof raw.oauth.clientId === "string" && raw.oauth.clientId.trim()
            ? raw.oauth.clientId.trim().slice(0, 256)
            : undefined;
        normalizedOAuth = {
          type: "oauth2",
          authorizationUrl: authorizationUrl ?? "",
          tokenUrl: tokenUrl ?? "",
          scopes: [...new Set(scopes)],
          ...(clientId ? { clientId } : {}),
          ...(authorizationParams && Object.keys(authorizationParams).length > 0
            ? { authorizationParams }
            : {}),
        };
      } else if (raw.oauth.type === "bearer") {
        const headerName =
          typeof raw.oauth.headerName === "string" &&
          raw.oauth.headerName.trim()
            ? raw.oauth.headerName.trim()
            : "Authorization";
        if (
          !HEADER_NAME_RE.test(headerName) ||
          FORBIDDEN_HEADER_NAMES.has(headerName.toLowerCase())
        ) {
          issues.push({
            path: "oauth.headerName",
            code: "invalid_header_name",
            message: `非法的认证 Header 名称：${headerName}`,
            severity: "error",
          });
        } else {
          normalizedOAuth = {
            type: "bearer",
            ...(headerName !== "Authorization" ? { headerName } : {}),
          };
        }
      } else if (raw.oauth.type === "api-key") {
        const headerName =
          typeof raw.oauth.headerName === "string"
            ? raw.oauth.headerName.trim()
            : "";
        if (
          !headerName ||
          !HEADER_NAME_RE.test(headerName) ||
          FORBIDDEN_HEADER_NAMES.has(headerName.toLowerCase())
        ) {
          issues.push({
            path: "oauth.headerName",
            code: "invalid_header_name",
            message: "api-key 认证必须声明合法的 headerName。",
            severity: "error",
          });
        } else {
          normalizedOAuth = { type: "api-key", headerName };
        }
      } else {
        issues.push({
          path: "oauth.type",
          code: "unsupported_oauth_type",
          message: "oauth.type 仅支持 oauth2、bearer 或 api-key。",
          severity: "error",
        });
      }
    }
  }

  // ── 校验 configSchema ───────────────────────────────────────────────────
  const rawConfig = raw.configSchema ?? [];
  const configSchema: AppConfigField[] = [];
  const configKeys = new Set<string>();
  if (!Array.isArray(rawConfig)) {
    issues.push({
      path: "configSchema",
      code: "invalid_config_schema",
      message: "configSchema 必须是数组。",
      severity: "error",
    });
  } else {
    if (rawConfig.length > MAX_APP_CONFIG_FIELDS) {
      issues.push({
        path: "configSchema",
        code: "too_many_config_fields",
        message: `配置项数量不能超过 ${MAX_APP_CONFIG_FIELDS} 个。`,
        severity: "error",
      });
    }
    for (let i = 0; i < rawConfig.length; i += 1) {
      const item = rawConfig[i];
      if (!isRecordObject(item)) {
        issues.push({
          path: `configSchema[${i}]`,
          code: "invalid_config_field",
          message: "配置项必须是对象。",
          severity: "error",
        });
        continue;
      }
      const key = typeof item.key === "string" ? item.key.trim() : "";
      if (!CONFIG_KEY_RE.test(key)) {
        issues.push({
          path: `configSchema[${i}].key`,
          code: "invalid_config_key",
          message: `配置键 "${key}" 必须为大写字母开头的字母/数字/下划线标识。`,
          severity: "error",
        });
        continue;
      }
      if (isReservedConfigKey(key)) {
        issues.push({
          path: `configSchema[${i}].key`,
          code: "reserved_config_key",
          message: `禁止占用宿主/运行时保留环境变量名：${key}`,
          severity: "error",
        });
        continue;
      }
      if (configKeys.has(key)) {
        issues.push({
          path: `configSchema[${i}].key`,
          code: "duplicate_config_key",
          message: `重复的配置键：${key}`,
          severity: "error",
        });
        continue;
      }
      configKeys.add(key);
      const secret = item.secret === true;
      const required = item.required === true;
      const fieldName = normalizeLocalizedText(
        item.name ?? key,
        100,
        `configSchema[${i}].name`,
        issues,
      );
      const fieldDescription =
        item.description !== undefined
          ? normalizeLocalizedText(
              item.description,
              400,
              `configSchema[${i}].description`,
              issues,
            )
          : undefined;
      let defaultValue: string | undefined;
      if (item.defaultValue !== undefined) {
        if (secret) {
          issues.push({
            path: `configSchema[${i}].defaultValue`,
            code: "secret_default_forbidden",
            message: `敏感字段 ${key} 禁止声明 defaultValue。`,
            severity: "error",
          });
        } else if (
          typeof item.defaultValue !== "string" ||
          item.defaultValue.length > 1024 ||
          item.defaultValue.includes("\0")
        ) {
          issues.push({
            path: `configSchema[${i}].defaultValue`,
            code: "invalid_default_value",
            message: `configSchema[${i}].defaultValue 必须为合法短字符串。`,
            severity: "error",
          });
        } else {
          defaultValue = item.defaultValue;
        }
      }
      configSchema.push({
        key,
        name: fieldName,
        ...(fieldDescription ? { description: fieldDescription } : {}),
        secret,
        required,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    }
  }

  // Host 托管 OAuth2 自动补齐标准配置项，密钥绝不随包导出。
  if (
    normalizedRuntime.kind === "node-stdio" &&
    normalizedOAuth?.type === "oauth2"
  ) {
    const oauthDefaults: AppConfigField[] = [
      {
        key: "OAUTH_CLIENT_ID",
        name: { en: "OAuth Client ID", "zh-CN": "OAuth Client ID" },
        secret: false,
        required: !normalizedOAuth.clientId,
      },
      {
        key: "OAUTH_CLIENT_SECRET",
        name: { en: "OAuth Client Secret", "zh-CN": "OAuth Client Secret" },
        secret: true,
        required: false,
      },
    ];
    for (const field of oauthDefaults) {
      if (!configKeys.has(field.key)) {
        configKeys.add(field.key);
        configSchema.push(field);
      }
    }
  }

  // ── 校验 permissions ────────────────────────────────────────────────────
  const rawPerms = raw.permissions;
  const networkOrigins: string[] = [];
  if (rawPerms !== undefined) {
    if (!isRecordObject(rawPerms)) {
      issues.push({
        path: "permissions",
        code: "invalid_permissions",
        message: "permissions 必须是对象。",
        severity: "error",
      });
    } else {
      if (rawPerms.workspace !== undefined && rawPerms.workspace !== "none") {
        issues.push({
          path: "permissions.workspace",
          code: "invalid_workspace_permission",
          message:
            'permissions.workspace 必须为 "none"（沙箱不共享宿主工作区）。',
          severity: "error",
        });
      }
      const rawNet = rawPerms.network ?? [];
      if (!Array.isArray(rawNet) || rawNet.length > MAX_APP_NETWORK_ORIGINS) {
        issues.push({
          path: "permissions.network",
          code: "invalid_network_permissions",
          message: `permissions.network 必须是最多 ${MAX_APP_NETWORK_ORIGINS} 项的 origin 数组。`,
          severity: "error",
        });
      } else {
        for (let i = 0; i < rawNet.length; i += 1) {
          const validUrl = validateHttpsPublicUrl(
            rawNet[i],
            `permissions.network[${i}]`,
            issues,
          );
          if (validUrl) {
            const parsed = new URL(validUrl);
            if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
              issues.push({
                path: `permissions.network[${i}]`,
                code: "origin_only",
                message: `网络权限必须为精确 origin（不含路径或查询串）：${String(rawNet[i])}`,
                severity: "error",
              });
            } else {
              networkOrigins.push(parsed.origin);
            }
          }
        }
      }
    }
  }

  // ── 校验 skills ─────────────────────────────────────────────────────────
  const rawSkills = raw.skills ?? [];
  const skills: AppSkillEntry[] = [];
  const skillIds = new Set<string>();
  if (!Array.isArray(rawSkills)) {
    issues.push({
      path: "skills",
      code: "invalid_skills",
      message: "skills 必须是数组。",
      severity: "error",
    });
  } else {
    if (rawSkills.length > MAX_APP_SKILLS) {
      issues.push({
        path: "skills",
        code: "too_many_skills",
        message: `捆绑技能数量不能超过 ${MAX_APP_SKILLS} 个。`,
        severity: "error",
      });
    }
    for (let i = 0; i < rawSkills.length; i += 1) {
      const item = rawSkills[i];
      if (!isRecordObject(item)) {
        issues.push({
          path: `skills[${i}]`,
          code: "invalid_skill",
          message: "技能条目必须是对象。",
          severity: "error",
        });
        continue;
      }
      const skillId = typeof item.id === "string" ? item.id.trim() : "";
      if (!APP_ID_RE.test(skillId) || skillIds.has(skillId)) {
        issues.push({
          path: `skills[${i}].id`,
          code: "invalid_skill_id",
          message: `技能 id "${skillId}" 无效或重复。`,
          severity: "error",
        });
        continue;
      }
      const skillPathCheck = validateSafePackagePath(item.path);
      if (
        !skillPathCheck.ok ||
        !skillPathCheck.path ||
        posix.basename(skillPathCheck.path) !== "SKILL.md"
      ) {
        issues.push({
          path: `skills[${i}].path`,
          code: "invalid_skill_path",
          message: "技能路径必须是安全的相对路径且文件名必须为 SKILL.md。",
          severity: "error",
        });
        continue;
      }
      const skillFile = fileMap.get(skillPathCheck.path);
      if (skillFile?.file.encoding !== "utf8") {
        issues.push({
          path: `skills[${i}].path`,
          code: "missing_skill_file",
          message: `技能文件 ${skillPathCheck.path} 必须在 files 中且为 utf8 编码。`,
          severity: "error",
        });
        continue;
      }
      const rawReqTools = item.requiresTools ?? [];
      const requiresTools: string[] = [];
      if (!Array.isArray(rawReqTools) || rawReqTools.length > 100) {
        issues.push({
          path: `skills[${i}].requiresTools`,
          code: "invalid_requires_tools",
          message: "requiresTools 必须是最多 100 项的工具名数组。",
          severity: "error",
        });
      } else {
        for (const toolName of rawReqTools) {
          if (typeof toolName !== "string" || !TOOL_NAME_RE.test(toolName)) {
            issues.push({
              path: `skills[${i}].requiresTools`,
              code: "invalid_tool_name",
              message: `非法的技能依赖工具名：${String(toolName)}`,
              severity: "error",
            });
          } else {
            requiresTools.push(toolName);
          }
        }
      }
      skillIds.add(skillId);
      skills.push({
        id: skillId,
        path: skillPathCheck.path,
        name: normalizeLocalizedText(
          item.name ?? skillId,
          100,
          `skills[${i}].name`,
          issues,
        ),
        description: normalizeLocalizedText(
          item.description ?? description,
          2000,
          `skills[${i}].description`,
          issues,
        ),
        requiresTools: [...new Set(requiresTools)],
      });
    }
  }

  if (normalizedRuntime.kind === "skills-only" && skills.length === 0) {
    issues.push({
      path: "skills",
      code: "empty_skills_only",
      message: "skills-only 类型的应用包必须至少声明 1 个有效技能。",
      severity: "error",
    });
  }

  // ── 校验 dependencies（可选声明，提示运行时不自动 npm install） ────────
  let dependencies: Record<string, string> | undefined;
  if (raw.dependencies !== undefined) {
    if (!isRecordObject(raw.dependencies)) {
      issues.push({
        path: "dependencies",
        code: "invalid_dependencies",
        message: "dependencies 必须是字符串键值对象。",
        severity: "error",
      });
    } else {
      dependencies = {};
      for (const [depName, depVer] of Object.entries(raw.dependencies)) {
        if (typeof depVer !== "string" || depVer.length > 80) {
          issues.push({
            path: `dependencies.${depName}`,
            code: "invalid_dependency_version",
            message: `依赖 ${depName} 版本号无效。`,
            severity: "error",
          });
        } else {
          dependencies[depName] = depVer;
        }
      }
    }
  }

  if (
    normalizedRuntime.kind === "node-stdio" &&
    networkOrigins.length === 0 &&
    normalizedOAuth
  ) {
    warnings.push({
      path: "permissions.network",
      code: "missing_network_declaration",
      message:
        "该应用声明了 OAuth/认证配置但未声明 permissions.network，建议列出实际访问的外部 API origin 以便用户审阅。",
      severity: "warning",
    });
  }

  if (issues.length > 0) {
    return {
      valid: false,
      errors: issues,
      warnings,
      totalBytes,
      fileCount: normalizedFiles.length,
    };
  }

  const basePkg: Omit<ChisaAppPackage, "packageDigest"> = {
    format: CHISABOT_APP_FORMAT,
    id,
    version,
    name,
    description,
    publisher,
    license,
    ...(icon ? { icon } : {}),
    runtime: normalizedRuntime,
    files: [...normalizedFiles].sort((a, b) => a.path.localeCompare(b.path)),
    configSchema,
    ...(normalizedOAuth ? { oauth: normalizedOAuth } : {}),
    skills,
    permissions: {
      network: [...new Set(networkOrigins)].sort(),
      workspace: "none",
    },
    ...(dependencies && Object.keys(dependencies).length > 0
      ? { dependencies }
      : {}),
  };

  const digest = computePackageDigest(basePkg);
  if (
    typeof raw.packageDigest === "string" &&
    raw.packageDigest.trim() &&
    raw.packageDigest.trim().toLowerCase() !== digest
  ) {
    warnings.push({
      path: "packageDigest",
      code: "digest_recomputed",
      message:
        "输入包自带的 packageDigest 与实际内容不一致，已按规范化内容重新计算真实 SHA-256 摘要。",
      severity: "warning",
    });
  }

  const normalized: ChisaAppPackage = {
    ...basePkg,
    packageDigest: digest,
  };

  return {
    valid: true,
    errors: [],
    warnings,
    normalized,
    digest,
    totalBytes,
    fileCount: normalized.files.length,
  };
}

/** 导出脱敏单 JSON 应用包：剥离全部用户凭据、配置值与 OAuth 令牌，并保证摘要精确匹配。 */
export function stripSecretsForExport(pkg: ChisaAppPackage): ChisaAppPackage {
  const sanitizedOAuth: AppOAuthSpec | undefined = pkg.oauth
    ? pkg.oauth.type === "oauth2"
      ? {
          type: "oauth2",
          authorizationUrl: pkg.oauth.authorizationUrl,
          tokenUrl: pkg.oauth.tokenUrl,
          scopes: [...pkg.oauth.scopes],
          ...(pkg.oauth.clientId ? { clientId: pkg.oauth.clientId } : {}),
          ...(pkg.oauth.authorizationParams
            ? { authorizationParams: { ...pkg.oauth.authorizationParams } }
            : {}),
        }
      : pkg.oauth.type === "bearer"
        ? {
            type: "bearer",
            ...(pkg.oauth.headerName
              ? { headerName: pkg.oauth.headerName }
              : {}),
          }
        : {
            type: "api-key",
            headerName: pkg.oauth.headerName,
          }
    : undefined;

  const base: Omit<ChisaAppPackage, "packageDigest"> = {
    format: CHISABOT_APP_FORMAT,
    id: pkg.id,
    version: pkg.version,
    name: { ...pkg.name },
    description: { ...pkg.description },
    publisher: pkg.publisher,
    license: pkg.license,
    ...(pkg.icon ? { icon: pkg.icon } : {}),
    runtime: { ...pkg.runtime },
    files: pkg.files.map((file) => ({
      path: file.path,
      encoding: file.encoding,
      content: file.content,
      ...(file.bytes !== undefined ? { bytes: file.bytes } : {}),
      ...(file.sha256 !== undefined ? { sha256: file.sha256 } : {}),
    })),
    configSchema: pkg.configSchema.map((field) => ({
      key: field.key,
      name: { ...field.name },
      ...(field.description ? { description: { ...field.description } } : {}),
      secret: field.secret,
      required: field.required,
      ...(!field.secret && field.defaultValue !== undefined
        ? { defaultValue: field.defaultValue }
        : {}),
    })),
    ...(sanitizedOAuth ? { oauth: sanitizedOAuth } : {}),
    skills: pkg.skills.map((skill) => ({
      ...skill,
      name: { ...skill.name },
      description: { ...skill.description },
      requiresTools: [...skill.requiresTools],
    })),
    permissions: {
      network: [...pkg.permissions.network],
      workspace: "none",
    },
    ...(pkg.dependencies ? { dependencies: { ...pkg.dependencies } } : {}),
  };

  return {
    ...base,
    packageDigest: computePackageDigest(base),
  };
}

export function extractIconDataUrl(pkg: ChisaAppPackage): string | null {
  if (!pkg.icon) return null;
  const file = pkg.files.find((item) => item.path === pkg.icon);
  if (!file) return null;
  const ext = posix.extname(pkg.icon).slice(1).toLowerCase();
  const mimeExt = ext === "jpg" ? "jpeg" : ext;
  const base64 =
    file.encoding === "base64"
      ? file.content
      : Buffer.from(file.content, "utf8").toString("base64");
  return `data:image/${mimeExt};base64,${base64}`;
}

export function buildFilePreviews(
  pkg: ChisaAppPackage,
): AppPackageFilePreview[] {
  return pkg.files.map((file) => {
    const buf = Buffer.from(file.content, file.encoding);
    const sha256 = file.sha256 ?? sha256Hex(buf);
    if (file.encoding !== "utf8") {
      return {
        path: file.path,
        encoding: file.encoding,
        bytes: buf.length,
        sha256,
        preview: null,
        truncated: false,
      };
    }
    const truncated = file.content.length > MAX_PREVIEW_CHARS;
    return {
      path: file.path,
      encoding: file.encoding,
      bytes: buf.length,
      sha256,
      preview: truncated
        ? `${file.content.slice(0, MAX_PREVIEW_CHARS)}\n…（已截断）`
        : file.content,
      truncated,
    };
  });
}
