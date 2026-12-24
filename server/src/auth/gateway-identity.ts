import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import type { MiddlewareHandler } from "hono";
import { defaultRuntimeEnvironment } from "../config";
import { authenticationRequired } from "../conversations/protocol";
import { DEV_ACTOR } from "./dev-actor";
import type { AppVariables, AuthenticatedActor, RoleRepository } from "./guards";
import { permissionsForRole } from "./permissions";
import type { ChisaBotRole } from "./roles";

/**
 * 登录网关传来的签名身份（多账号，CB-040，docs/deploy.md）。
 *
 * 公网只经过 nginx 网关：网关的登录服务（deploy/public/auth/server.ts）认证会话后，在
 * `/_internal/check` 的响应头里给出 `X-ChisaBot-Identity`，nginx 用 `auth_request_set` 把它原样转给应用。
 * 格式：`v1.<base64url(JSON {u, n, r, t})>.<base64url(HMAC-SHA256(secret, "v1." + payload))>`
 *   u = 用户 id（管理员固定为 dev-local-user，和以前单用户时的数据是同一个人）；n = 显示名；
 *   r = admin | user；t = 签发时间（毫秒）；j = 一次性随机数（16 字节，审计 #5）。只在 ±2 分钟内有效（网关每个请求现签）。
 *   防重放：带 j 的身份头在有效期内只能用一次（{@link GatewayReplayCache}，在 serve 入口每个 HTTP 请求消费一次），
 *   重放 → 401。不带 j 的旧格式（升级前的网关）照旧放行，网关升级后自然消失。
 *
 * 判定（只在 CHISABOT_SINGLE_USER + 配了密钥时启用）：
 *  - 有身份头且验签通过 → 这个人；
 *  - 有身份头但无效 → 401；
 *  - 没有身份头、但请求经过了网关（带 X-Forwarded-For / X-Real-IP，nginx 每个转发都会设）→ 401；
 *  - 没有身份头、带 {@link LOCAL_CALLER_HEADER}（值 = 网关密钥，常量时间比较）→ 管理员
 *    （发布脚本、自检、更新器、登录网关对本机的设备状态探测）。**不再**把「没有代理头」当成受信：
 *    容器挂在共享 Docker 网络上时，兄弟容器直连 :3001 也不会带这些头（CR-P1-02）。
 *  - Local-Caller **绑定**：仅接受「非网关直连」（无 X-Forwarded-For / X-Real-IP）。公网 nginx
 *    必须清空该头（deploy/public/nginx.conf）；经网关带 Local-Caller 一律 refuse。刮数只用
 *    `127.0.0.1:3001` + Local-Caller（见 docs/deploy.md）。
 *  - 都没有 → 401。紧急逃生：环境变量 CHISABOT_TRUST_UNSIGNED_LOCAL=1（不安全，见 pipeline-run）。
 */

export const GATEWAY_IDENTITY_HEADER = "x-chisabot-identity";
/** 本机受信调用方证明（值 = CHISABOT_GATEWAY_SECRET）。没有身份头时必须带这个，才能当管理员。 */
export const LOCAL_CALLER_HEADER = "x-chisabot-local-caller";
const MAX_SKEW_MS = 2 * 60_000;

export type GatewayIdentity = {
  id: string;
  name: string;
  role: ChisaBotRole;
  issuedAt: number;
  version?: number;
  nonce?: string;
};

const b64 = (value: Buffer | string) =>
  Buffer.from(value).toString("base64url");

function mac(secret: string, body: string): Buffer {
  return createHmac("sha256", secret).update(body).digest();
}

/** 签一个身份（网关里有一份同样的实现；测试里互相校验）。 */
export function signGatewayIdentity(
  secret: string,
  identity: {
    id: string;
    name: string;
    role: ChisaBotRole;
    version?: number;
  },
  now = Date.now(),
): string {
  const payload = b64(
    JSON.stringify({
      u: identity.id,
      n: identity.name,
      r: identity.role,
      ...(identity.version !== undefined ? { v: identity.version } : {}),
      t: now,
      j: randomBytes(16).toString("base64url"),
    }),
  );
  const body = `v1.${payload}`;
  return `${body}.${b64(mac(secret, body))}`;
}

const USER_ID = /^[A-Za-z0-9_-]{3,64}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

/** 验签；任何不对（格式、签名、过期、字段）都返回 null。 */
export function verifyGatewayIdentity(
  secret: string,
  header: string | null | undefined,
  now = Date.now(),
): GatewayIdentity | null {
  if (!secret || typeof header !== "string" || header.length > 1024)
    return null;
  const parts = header.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const [, payloadPart, signaturePart] = parts;
  if (payloadPart === undefined || signaturePart === undefined) return null;
  const body = `v1.${payloadPart}`;
  const expected = mac(secret, body);
  let given: Buffer;
  try {
    given = Buffer.from(signaturePart, "base64url");
  } catch {
    return null;
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { u, n, r, t, v, j } = parsed as Record<string, unknown>;
  if (typeof u !== "string" || !USER_ID.test(u)) return null;
  if (r !== "admin" && r !== "user") return null;
  if (
    typeof t !== "number" ||
    !Number.isFinite(t) ||
    Math.abs(now - t) > MAX_SKEW_MS
  )
    return null;
  if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1))
    return null;
  if (j !== undefined && (typeof j !== "string" || !NONCE.test(j))) return null;
  const name = typeof n === "string" && n.trim() ? n.trim().slice(0, 64) : u;
  return {
    id: u,
    name,
    role: r,
    issuedAt: t,
    ...(typeof v === "number" ? { version: v } : {}),
    ...(typeof j === "string" ? { nonce: j } : {}),
  };
}

/**
 * 身份头一次性检查（审计 #5）：记住有效期内见过的签名摘要，同一个头第二次出现就拒绝。
 * 过期时间 = 签发时间 + 允许偏差（之后 verify 本身就拒绝，不必再记）；容量有上限，满了先清过期的，
 * 仍满则丢最早的（Map 按插入顺序）——宁可极端洪峰下少记几条，也不让缓存把内存吃光或误拒正常用户。
 */
export class GatewayReplayCache {
  private readonly seen = new Map<string, number>();
  constructor(readonly capacity = 100_000) {}

  get size(): number {
    return this.seen.size;
  }

  /** 第一次见到 → true 并记下；有效期内再见 → false。 */
  consume(header: string, expiresAt: number, now = Date.now()): boolean {
    const key = createHash("sha256").update(header).digest("base64url");
    const until = this.seen.get(key);
    if (until !== undefined && until >= now) return false;
    if (until !== undefined) this.seen.delete(key);
    if (this.seen.size >= this.capacity) this.sweep(now);
    while (this.seen.size >= this.capacity) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    this.seen.set(key, expiresAt);
    return true;
  }

  /** 清掉已过期的条目。 */
  sweep(now = Date.now()): void {
    for (const [key, until] of this.seen)
      if (until < now) this.seen.delete(key);
  }
}

/**
 * serve 入口调用：这个 HTTP 请求带的身份头是不是重放。只管「验签通过且带 j」的头；
 * 无效的头交给后面的 resolveGatewayRequest 照旧 401，旧格式（无 j）照旧放行。
 * 同一个请求在应用内部会被多处 resolve（守卫、conversation runtime 两次、WebSocket），所以消费只在入口做一次。
 */
export function isReplayedGatewayIdentity(
  secret: string,
  headers: Headers,
  cache: GatewayReplayCache,
  now = Date.now(),
): boolean {
  const header = headers.get(GATEWAY_IDENTITY_HEADER);
  if (!header) return false;
  const identity = verifyGatewayIdentity(secret, header, now);
  if (!identity?.nonce) return false;
  return !cache.consume(header, identity.issuedAt + MAX_SKEW_MS, now);
}

/** 读密钥：CHISABOT_GATEWAY_SECRET 或 CHISABOT_GATEWAY_SECRET_FILE（≥32 字符）；没配 = 不启用。 */
export function gatewaySecretFromEnvironment(
  environment: Record<string, string | undefined>,
): string | undefined {
  let secret = environment.CHISABOT_GATEWAY_SECRET?.trim();
  const file = environment.CHISABOT_GATEWAY_SECRET_FILE?.trim();
  if (!secret && file) {
    try {
      secret = readFileSync(file, "utf8").trim();
    } catch {
      throw new Error(`CHISABOT_GATEWAY_SECRET_FILE ${file} 读不到。`);
    }
  }
  if (!secret) return undefined;
  if (secret.length < 32)
    throw new Error("CHISABOT_GATEWAY_SECRET 至少 32 个字符。");
  return secret;
}

/** 请求是不是经过了公网网关（nginx 对每个转发到应用的请求都设 X-Forwarded-For）。 */
function viaGateway(headers: Headers): boolean {
  return Boolean(headers.get("x-forwarded-for") || headers.get("x-real-ip"));
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function ipv4InCidr(ip: string, cidr: string): boolean {
  const [base, prefixRaw] = cidr.split("/");
  const prefix = Number(prefixRaw);
  if (!base || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const left = parseIpv4(ip);
  const right = parseIpv4(base);
  if (!left || !right) return false;
  const mask =
    prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const toInt = (octets: [number, number, number, number]) =>
    ((octets[0] << 24) |
      (octets[1] << 16) |
      (octets[2] << 8) |
      octets[3]) >>>
    0;
  return (toInt(left) & mask) === (toInt(right) & mask);
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (!normalized) return false;
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  if (/^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized)) return true;
  const octets = parseIpv4(normalized);
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function configuredTrustedProxies(): ReadonlySet<string> | undefined {
  const raw = process.env.CHISABOT_TRUSTED_PROXY_CIDRS?.trim();
  if (!raw) return undefined;
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? new Set(entries) : undefined;
}

/** 对端地址是否属于可信反向代理（显式 CIDR 白名单，默认回环 + 私有网段）。 */
export function isTrustedProxyAddress(
  ip: string,
  trustedProxies?: ReadonlySet<string>,
): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^::ffff:/, "");
  if (!normalized) return false;
  const rules = trustedProxies ?? configuredTrustedProxies();
  if (!rules || rules.size === 0) return isPrivateOrLoopbackIp(normalized);
  for (const rawRule of rules) {
    const rule = rawRule.trim().toLowerCase().replace(/^::ffff:/, "");
    if (!rule) continue;
    if (rule === normalized) return true;
    if (rule.includes("/") && ipv4InCidr(normalized, rule)) return true;
  }
  return false;
}

/**
 * 经网关来的请求的真实客户端 IP（审计 #5），所有按 IP 计数的限速都用它（设备令牌、IM OneBot 反向连接）。
 * nginx 在每个转发 location 里把 X-Real-IP 和 X-Forwarded-For 都覆盖成 realip 处理后的 `$remote_addr`
 * （只信 Cloudflare 网段给的 CF-Connecting-IP），并清掉客户端自带的 CF-Connecting-IP；所以这里只读这两个头
 * （X-Real-IP 优先），**从不**读 CF-Connecting-IP。
 *
 * 只有对端地址是可信代理（回环 / 私有网段，或 CHISABOT_TRUSTED_PROXY_CIDRS 显式白名单）时才采信转发头；
 * 直连公网请求直接返回 socket 地址，防止伪造限流键与审计 IP。未提供 remoteAddress 时保持旧行为（测试/兼容）。
 */
export function gatewayClientIp(
  headers: Headers,
  options: {
    remoteAddress?: string | null;
    trustedProxies?: ReadonlySet<string>;
  } = {},
): string | null {
  const remote = options.remoteAddress?.trim() || null;
  if (remote && !isTrustedProxyAddress(remote, options.trustedProxies)) {
    return remote.slice(0, 64);
  }
  const ip =
    headers.get("x-real-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return ip ? ip.slice(0, 64) : remote ? remote.slice(0, 64) : null;
}
/** 本机调用方是否出示了与网关密钥匹配的 {@link LOCAL_CALLER_HEADER}（常量时间比较）。 */
export function localCallerAuthorized(
  secret: string,
  headers: Headers,
): boolean {
  if (!secret) return false;
  const given = headers.get(LOCAL_CALLER_HEADER);
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 紧急：允许没有身份头、也没有本机证明的直连当管理员（默认关）。 */
export function trustUnsignedLocal(
  environment: Record<string, string | undefined> = defaultRuntimeEnvironment(),
): boolean {
  return environment.CHISABOT_TRUST_UNSIGNED_LOCAL?.trim() === "1";
}

export type GatewayResolution =
  | { kind: "actor"; actor: AuthenticatedActor; version?: number }
  | { kind: "refuse" };

/** 网关账号对应到应用里的人。管理员 = DEV_ACTOR（同一个 id / 邮箱，原有数据不变）。 */
export function actorForIdentity(
  identity: GatewayIdentity,
): AuthenticatedActor {
  if (identity.id === DEV_ACTOR.id) return { ...DEV_ACTOR, role: "admin" };
  return {
    id: identity.id,
    email: gatewayUserEmail(identity.id),
    name: identity.name,
    role: identity.role,
  };
}

/** 朋友账号在 users 表里的邮箱（只是唯一键，不发邮件）。 */
export function gatewayUserEmail(id: string): string {
  return `${id}@accounts.chisabot.local`;
}

export function resolveGatewayRequest(
  secret: string,
  headers: Headers,
  now = Date.now(),
  environment: Record<string, string | undefined> = defaultRuntimeEnvironment(),
): GatewayResolution {
  const header = headers.get(GATEWAY_IDENTITY_HEADER);
  if (header) {
    const identity = verifyGatewayIdentity(secret, header, now);
    return identity
      ? {
          kind: "actor",
          actor: actorForIdentity(identity),
          ...(identity.version !== undefined
            ? { version: identity.version }
            : {}),
        }
      : { kind: "refuse" };
  }
  if (viaGateway(headers)) return { kind: "refuse" };
  if (localCallerAuthorized(secret, headers))
    return { kind: "actor", actor: DEV_ACTOR };
  if (trustUnsignedLocal(environment))
    return { kind: "actor", actor: DEV_ACTOR };
  return { kind: "refuse" };
}

export type ProvisionUser =
  | ((
      actor: AuthenticatedActor,
      meta?: { version?: number; issuedAt?: number },
    ) => Promise<AuthenticatedActor | null>)
  | ((
      actor: AuthenticatedActor,
      meta?: { version?: number; issuedAt?: number },
    ) => Promise<void>);

/**
 * 网关身份模式的 requireUser：认出是谁，第一次见到的朋友账号自动在 users / user_roles 建行（provision）。
 * 401 带 chisabotAuthRequired，网页里的 workspace.js 会据此跳回登录页。
 */
export function createGatewayRequireUser(
  secret: string,
  provision: ProvisionUser,
  roleRepository?: RoleRepository,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (context, next) => {
    const headers = context.req.raw.headers;
    const resolved = resolveGatewayRequest(secret, headers);
    if (resolved.kind === "refuse") {
      return context.json(
        { ok: false, error: "请先登录。", ...authenticationRequired() },
        401,
      );
    }
    const rawHeader = headers.get(GATEWAY_IDENTITY_HEADER);
    const issuedAt = rawHeader
      ? verifyGatewayIdentity(secret, rawHeader)?.issuedAt
      : undefined;
    const effective = await provision(resolved.actor, {
      ...(resolved.version !== undefined ? { version: resolved.version } : {}),
      ...(issuedAt !== undefined ? { issuedAt } : {}),
    });
    if (effective === null) {
      return context.json(
        { ok: false, error: "请先登录。", ...authenticationRequired() },
        401,
      );
    }
    const actor = effective ?? resolved.actor;
    let enriched = actor;
    if (roleRepository) {
      let membership = await roleRepository.membershipForUser?.(actor.id);
      if (!membership && roleRepository.ensureMembership) {
        membership = await roleRepository.ensureMembership(
          actor.id,
          actor.role,
        );
      }
      if (membership) {
        enriched = {
          ...actor,
          organizationId: membership.organizationId,
          orgRole: membership.role,
          permissions: permissionsForRole(membership.role),
        };
      }
    }
    context.set("actor", enriched);
    await next();
  };
}
