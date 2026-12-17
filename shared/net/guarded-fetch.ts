import { lookup as dnsLookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, connect as netConnect, type Socket } from "node:net";
import type { Readable } from "node:stream";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Client as TunnelClient } from "undici-tunnel";
import { OPS_CODES } from "../ops-codes";
import { bumpOps } from "../ops-counters";
import {
  checkPublicUrl,
  expandIpv6,
  isBlockedAddress,
  isBlockedAddressAllowPrivate,
  isBlockedHostname,
  isBlockedHostnameAllowPrivate,
  isFakeIpAddress,
} from "./ssrf";

/**
 * 只连公网的 GET（链接预览卡和预览截图共用，2026-10-13）。
 *
 * 和普通 fetch 的区别：
 * - 先自己解析 DNS，所有解析结果都必须是公网地址（`ssrf.ts`），然后把连接**钉死在刚检查过的那个 IP 上**
 *   （node:http 的 `lookup` 钩子，Bun 实测会用它），所以不存在「检查时是公网、连接时变内网」的 DNS 重绑定窗口；
 *   HTTPS 仍按原主机名校验证书（SNI / servername 不变）。
 * - 重定向不自动跟：每一跳都重新走一遍上面的检查，最多 {@link GuardedFetchOptions.maxRedirects} 跳。
 * - 有总时限、有字节上限（解压后计），超了就截断并标 `truncated`，不会把大文件读进内存。
 * - 只允许 http / https，网址里不能带账号密码。
 */

export class BlockedUrlError extends Error {
  constructor(message = "不能访问内网地址") {
    super(message);
    this.name = "BlockedUrlError";
  }
}

function denySsrf(message?: string): never {
  bumpOps(OPS_CODES.SSRF_DENIED, {
    fields: message ? { reason: message.slice(0, 80) } : {},
  });
  throw new BlockedUrlError(message);
}

export type GuardedResponse = {
  /** 最后一跳的网址（跟完重定向之后）。 */
  url: string;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  body: Buffer;
  /** 超过 maxBytes 被截断。 */
  truncated: boolean;
};

export type GuardedFetchOptions = {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  /** Return 3xx responses directly without following the Location hop. */
  manualRedirect?: boolean;
  /**
   * 显式指定重定向策略：
   * - `"error"`：OAuth token 交换、联邦签名信封等敏感请求强制拒接一切 3xx 重定向并抛错（透传 `redirect: "error"`）；
   * - `"manual"`：同 `manualRedirect: true`，原样返回 3xx；
   * - `"follow"`（默认）：按 `maxRedirects` 逐跳执行 SSRF 校验后跟随。
   */
  redirectMode?: "follow" | "manual" | "error";
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** 读到这么多字节就够了（例如 HTML 只要 <head>），可以提前停；默认 = maxBytes。 */
  stopAfterBytes?: number;
  /** 默认 GET。vault api_request 等需要 POST/PUT 时传入（CR #215 残留）。 */
  method?: string;
  /** 与 method 一起用；只在非 GET/HEAD 时发送。 */
  body?: string | Buffer | Uint8Array;
  /** 可选自定义 fetch 实现（例如测试注入的 mock fetch）；默认走内置 DNS 钉死连接。 */
  fetchImpl?: typeof fetch;
  /** 测试用：替换 DNS 解析。 */
  resolve?: (
    hostname: string,
  ) => Promise<{ address: string; family: number }[]>;
  /** 测试用：替换「这个 IP 能不能连」。 */
  isBlocked?: (address: string) => boolean;
  /**
   * 自托管 IM 协议端的内网放行（管理员显式开关）：本机 / RFC1918 可以连，
   * 云元数据等地址仍拦（`ssrf.ts` 的 ALLOW_PRIVATE 名单）；只对第一跳生效——重定向目标一律回到普通政策。
   * 用户 / 模型给的网址永远不传这个。
   */
  allowPrivate?: boolean;
  /**
   * 允许非字面量公网域名解析到代理 TUN Fake-IP（`198.18.0.0/15`、`fc00::/18`）。
   * 缺省遵循 {@link configureGuardedFetchPolicy} 或 `CHISABOT_DESKTOP_LOCAL` / `CHISABOT_ALLOW_FAKE_IP`。
   */
  allowFakeIpForHostnames?: boolean;
  /** 显式指定代理 URL，或传 `false` 禁用环境变量代理。 */
  proxy?: string | false;
  /** 测试用：替换环境变量源（用于解析 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY）。 */
  env?: Readonly<Record<string, string | undefined>>;
};

export type GuardedFetchPolicy = {
  /** 允许非字面量公网域名解析到代理 TUN Fake-IP（`198.18.0.0/15`、`fc00::/18`）。 */
  allowFakeIpForHostnames?: boolean;
};

let configuredPolicy: GuardedFetchPolicy = {};

export function configureGuardedFetchPolicy(policy: GuardedFetchPolicy): void {
  configuredPolicy = { ...policy };
}

export function getGuardedFetchPolicy(): GuardedFetchPolicy {
  return { ...configuredPolicy };
}

function envFlagTrue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): boolean {
  const val = getEnvValue(env, name)?.trim().toLowerCase();
  return val === "1" || val === "true";
}

function shouldAllowFakeIpForHostnames(
  override: boolean | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (override !== undefined) return override;
  if (configuredPolicy.allowFakeIpForHostnames !== undefined) {
    return configuredPolicy.allowFakeIpForHostnames;
  }
  return (
    envFlagTrue(env, "CHISABOT_ALLOW_FAKE_IP") ||
    envFlagTrue(env, "CHISABOT_DESKTOP_LOCAL")
  );
}

export type ParsedProxy = {
  protocol: "http" | "https" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
};

function getEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!env) return undefined;
  const lower = name.toLowerCase();
  const upper = name.toUpperCase();
  if (typeof env[lower] === "string" && env[lower].trim()) return env[lower];
  if (typeof env[upper] === "string" && env[upper].trim()) return env[upper];
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim()) {
      return v;
    }
  }
  return undefined;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseProxyUrl(raw: string | undefined): ParsedProxy | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  let protocol: ParsedProxy["protocol"];
  let defaultPort: number;
  if (proto === "http:") {
    protocol = "http";
    defaultPort = 80;
  } else if (proto === "https:") {
    protocol = "https";
    defaultPort = 443;
  } else if (proto === "socks5:" || proto === "socks5h:" || proto === "socks:") {
    protocol = "socks5";
    defaultPort = 1080;
  } else {
    return null;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").trim();
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const hasAuth = parsed.username !== "" || parsed.password !== "";
  return {
    protocol,
    host,
    port,
    ...(hasAuth
      ? {
          username: safeDecode(parsed.username),
          password: safeDecode(parsed.password),
        }
      : {}),
  };
}

function splitNoProxyHostPort(rule: string): { host: string; port?: number } {
  const trimmed = rule.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close > 0) {
      const host = trimmed.slice(1, close);
      const rest = trimmed.slice(close + 1);
      if (rest.startsWith(":")) {
        const port = Number(rest.slice(1));
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          return { host, port };
        }
      }
      return { host };
    }
  }
  // Bare IPv6 or CIDR (contains multiple colons or slash) has no trailing port.
  if (trimmed.includes("/") || trimmed.indexOf(":") !== trimmed.lastIndexOf(":")) {
    return { host: trimmed };
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > 0) {
    const port = Number(trimmed.slice(colon + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: trimmed.slice(0, colon), port };
    }
  }
  return { host: trimmed };
}

export function shouldBypassProxy(
  url: URL,
  noProxyRaw: string | undefined,
): boolean {
  if (!noProxyRaw?.trim()) return false;
  const targetHost = url.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const targetPort = Number(
    url.port || (url.protocol === "https:" ? 443 : 80),
  );
  const targetIpVersion = isIP(targetHost);

  for (const rawEntry of noProxyRaw.split(/[\s,]+/)) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === "*") return true;
    const { host: rawRuleHost, port: rulePort } = splitNoProxyHostPort(entry);
    if (rulePort !== undefined && rulePort !== targetPort) continue;

    if (rawRuleHost.includes("/")) {
      if (targetIpVersion === 0) continue;
      const [cidrAddr, prefixRaw] = rawRuleHost.split("/");
      const cidrIp = (cidrAddr ?? "").replace(/^\[|\]$/g, "");
      const cidrVersion = isIP(cidrIp);
      const prefix = Number(prefixRaw);
      if (
        cidrVersion === targetIpVersion &&
        Number.isInteger(prefix) &&
        prefix >= 0 &&
        prefix <= (cidrVersion === 4 ? 32 : 128)
      ) {
        try {
          const list = new BlockList();
          list.addSubnet(
            cidrIp,
            prefix,
            cidrVersion === 4 ? "ipv4" : "ipv6",
          );
          if (list.check(targetHost, cidrVersion === 4 ? "ipv4" : "ipv6")) {
            return true;
          }
        } catch {
          // Ignore malformed CIDR entry in NO_PROXY.
        }
      }
      continue;
    }

    const ruleHost = rawRuleHost.replace(/^\*?\./, "").replace(/\.+$/, "");
    if (!ruleHost) continue;
    if (targetHost === ruleHost) return true;
    if (targetIpVersion === 0 && targetHost.endsWith(`.${ruleHost}`)) {
      return true;
    }
  }
  return false;
}

export function resolveEnvProxyForUrl(
  url: URL,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedProxy | null {
  const noProxy = getEnvValue(env, "NO_PROXY");
  if (shouldBypassProxy(url, noProxy)) return null;
  const raw =
    url.protocol === "https:"
      ? (getEnvValue(env, "HTTPS_PROXY") ?? getEnvValue(env, "ALL_PROXY"))
      : (getEnvValue(env, "HTTP_PROXY") ?? getEnvValue(env, "ALL_PROXY"));
  return parseProxyUrl(raw);
}

function selectProxyForHop(
  url: URL,
  options: Pick<
    GuardedFetchOptions,
    "proxy" | "env" | "resolve" | "isBlocked"
  >,
): ParsedProxy | null {
  if (options.proxy === false) return null;
  if (typeof options.proxy === "string") {
    const noProxy = getEnvValue(options.env ?? process.env, "NO_PROXY");
    if (options.env && shouldBypassProxy(url, noProxy)) return null;
    return parseProxyUrl(options.proxy);
  }
  // Keep unit tests that inject custom `resolve`/`isBlocked` deterministic even when
  // the developer shell has HTTP_PROXY/HTTPS_PROXY set, unless `env` is explicitly passed.
  if ((options.resolve || options.isBlocked) && !options.env) {
    return null;
  }
  return resolveEnvProxyForUrl(url, options.env ?? process.env);
}

function proxyBasicAuthHeader(proxy: ParsedProxy): string | undefined {
  if (proxy.username === undefined && proxy.password === undefined) {
    return undefined;
  }
  const token = Buffer.from(
    `${proxy.username ?? ""}:${proxy.password ?? ""}`,
    "utf8",
  ).toString("base64");
  return `Basic ${token}`;
}

function remainingTimeMs(deadline: number | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  return deadline - Date.now();
}

function connectRawSocket(params: {
  host: string;
  port: number;
  secure: boolean;
  servername?: string;
  deadline?: number;
  signal?: AbortSignal;
}): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) return reject(new Error("已取消"));
    const remaining = remainingTimeMs(params.deadline);
    if (remaining !== undefined && remaining <= 0) {
      return reject(new Error("请求超时"));
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = params.secure
      ? tlsConnect({
          host: params.host,
          port: params.port,
          ...(params.servername ? { servername: params.servername } : {}),
          ALPNProtocols: ["http/1.1"],
        })
      : netConnect({ host: params.host, port: params.port });
    const connectedEvent = params.secure ? "secureConnect" : "connect";
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      socket.off(connectedEvent, onConnected);
      socket.off("error", onError);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("已取消"));
    const onError = (err: Error) => fail(err);
    const onConnected = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    if (remaining !== undefined) {
      timer = setTimeout(() => fail(new Error("请求超时")), remaining);
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once(connectedEvent, onConnected);
    socket.once("error", onError);
  });
}

function upgradeToTls(params: {
  socket: Socket;
  servername?: string;
  deadline?: number;
  signal?: AbortSignal;
}): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) {
      params.socket.destroy();
      return reject(new Error("已取消"));
    }
    const remaining = remainingTimeMs(params.deadline);
    if (remaining !== undefined && remaining <= 0) {
      params.socket.destroy();
      return reject(new Error("请求超时"));
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tlsSock = tlsConnect({
      socket: params.socket,
      ...(params.servername ? { servername: params.servername } : {}),
      ALPNProtocols: ["http/1.1"],
    });
    // Ensure a paused pre-handshake proxy socket resumes flowing into TLS on Bun.
    queueMicrotask(() => {
      if (!params.socket.destroyed) params.socket.resume();
    });
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      tlsSock.off("secureConnect", onConnected);
      tlsSock.off("error", onError);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSock.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("已取消"));
    const onError = (err: Error) => fail(err);
    const onConnected = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSock);
    };
    if (remaining !== undefined) {
      timer = setTimeout(() => fail(new Error("请求超时")), remaining);
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });
    tlsSock.once("secureConnect", onConnected);
    tlsSock.once("error", onError);
  });
}

function readSocketUntil(params: {
  socket: Socket | TLSSocket;
  predicate: (buf: Buffer) => boolean;
  deadline?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}): Promise<Buffer> {
  const maxBytes = params.maxBytes ?? 16 * 1024;
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) return reject(new Error("已取消"));
    const remaining = remainingTimeMs(params.deadline);
    if (remaining !== undefined && remaining <= 0) {
      return reject(new Error("请求超时"));
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      params.socket.off("data", onData);
      params.socket.off("error", onError);
      params.socket.off("close", onClose);
      params.socket.pause();
    };
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(buffer);
    };
    const onAbort = () => finish(new Error("已取消"));
    const onError = (err: Error) => finish(err);
    const onClose = () => finish(new Error("代理连接已关闭"));
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxBytes) {
        return finish(new Error("代理响应头过长"));
      }
      if (params.predicate(buffer)) {
        finish(null);
      }
    };
    if (remaining !== undefined) {
      timer = setTimeout(() => finish(new Error("请求超时")), remaining);
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });
    params.socket.on("data", onData);
    params.socket.once("error", onError);
    params.socket.once("close", onClose);
    params.socket.resume();
  });
}

async function openHttpConnectTunnel(
  url: URL,
  proxy: ParsedProxy,
  deadline: number | undefined,
  signal: AbortSignal | undefined,
): Promise<TLSSocket> {
  const targetHost = url.hostname.replace(/^\[|\]$/g, "");
  const targetPort = Number(url.port || 443);
  const authorityHost = isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost;
  const authority = `${authorityHost}:${targetPort}`;
  const rawSocket = await connectRawSocket({
    host: proxy.host,
    port: proxy.port,
    secure: proxy.protocol === "https",
    servername:
      proxy.protocol === "https" && !isIP(proxy.host) ? proxy.host : undefined,
    deadline,
    signal,
  });
  try {
    const authHeader = proxyBasicAuthHeader(proxy);
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      "Proxy-Connection: Keep-Alive",
      ...(authHeader ? [`Proxy-Authorization: ${authHeader}`] : []),
      "",
      "",
    ];
    rawSocket.write(lines.join("\r\n"));
    const headBuf = await readSocketUntil({
      socket: rawSocket,
      predicate: (buf) => buf.includes("\r\n\r\n"),
      deadline,
      signal,
    });
    const sepIndex = headBuf.indexOf("\r\n\r\n");
    const headerText = headBuf.subarray(0, sepIndex).toString("latin1");
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(headerText);
    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
    if (statusCode < 200 || statusCode >= 300) {
      throw new Error(`代理 CONNECT 隧道建立失败（HTTP ${statusCode || 0}）`);
    }
    const leftover = headBuf.subarray(sepIndex + 4);
    if (leftover.length > 0) {
      rawSocket.unshift(leftover);
    }
    return await upgradeToTls({
      socket: rawSocket as Socket,
      servername: isIP(targetHost) ? undefined : targetHost,
      deadline,
      signal,
    });
  } catch (error) {
    rawSocket.destroy();
    throw error;
  }
}

async function openSocks5Tunnel(
  url: URL,
  proxy: ParsedProxy,
  deadline: number | undefined,
  signal: AbortSignal | undefined,
): Promise<Socket | TLSSocket> {
  const targetHost = url.hostname.replace(/^\[|\]$/g, "");
  const targetPort = Number(
    url.port || (url.protocol === "https:" ? 443 : 80),
  );
  const rawSocket = (await connectRawSocket({
    host: proxy.host,
    port: proxy.port,
    secure: false,
    deadline,
    signal,
  })) as Socket;
  try {
    const hasAuth =
      proxy.username !== undefined || proxy.password !== undefined;
    rawSocket.write(
      hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00]),
    );
    const methodBuf = await readSocketUntil({
      socket: rawSocket,
      predicate: (buf) => buf.length >= 2,
      deadline,
      signal,
      maxBytes: 64,
    });
    if (methodBuf.length > 2) rawSocket.unshift(methodBuf.subarray(2));
    if (methodBuf[0] !== 0x05) {
      throw new Error("SOCKS5 代理协议版本无效");
    }
    const chosenMethod = methodBuf[1];
    if (chosenMethod === 0x02) {
      if (!hasAuth) throw new Error("SOCKS5 代理要求用户名和密码认证");
      const userBuf = Buffer.from(proxy.username ?? "", "utf8");
      const passBuf = Buffer.from(proxy.password ?? "", "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 代理凭据过长");
      }
      rawSocket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ]),
      );
      const authReply = await readSocketUntil({
        socket: rawSocket,
        predicate: (buf) => buf.length >= 2,
        deadline,
        signal,
        maxBytes: 64,
      });
      if (authReply.length > 2) rawSocket.unshift(authReply.subarray(2));
      if (authReply[1] !== 0x00) {
        throw new Error("SOCKS5 代理用户名或密码认证失败");
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error("SOCKS5 代理不支持可用的认证方式");
    }

    const ipVersion = isIP(targetHost);
    let addrPayload: Buffer;
    if (ipVersion === 4) {
      const octets = targetHost.split(".").map(Number);
      addrPayload = Buffer.from([0x01, ...octets]);
    } else if (ipVersion === 6) {
      const groups = expandIpv6(targetHost);
      if (!groups) throw new Error("目标 IPv6 地址无效");
      const bytes: number[] = [0x04];
      for (const g of groups) {
        bytes.push((g >> 8) & 0xff, g & 0xff);
      }
      addrPayload = Buffer.from(bytes);
    } else {
      const domainBuf = Buffer.from(targetHost, "utf8");
      if (domainBuf.length === 0 || domainBuf.length > 255) {
        throw new Error("目标域名长度超出 SOCKS5 限制");
      }
      addrPayload = Buffer.concat([
        Buffer.from([0x03, domainBuf.length]),
        domainBuf,
      ]);
    }
    rawSocket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00]),
        addrPayload,
        Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
      ]),
    );

    const socksReplyLen = (buf: Buffer): number => {
      if (buf.length < 4) return Number.POSITIVE_INFINITY;
      const atyp = buf[3];
      if (atyp === 0x01) return 10;
      if (atyp === 0x04) return 22;
      if (atyp === 0x03) {
        return buf.length >= 5 ? 7 + (buf[4] ?? 0) : Number.POSITIVE_INFINITY;
      }
      return 4;
    };
    const replyBuf = await readSocketUntil({
      socket: rawSocket,
      predicate: (buf) => buf.length >= socksReplyLen(buf),
      deadline,
      signal,
      maxBytes: 512,
    });
    const expectedLen = socksReplyLen(replyBuf);
    if (replyBuf.length > expectedLen) {
      rawSocket.unshift(replyBuf.subarray(expectedLen));
    }
    if (replyBuf[0] !== 0x05 || replyBuf[1] !== 0x00) {
      throw new Error(
        `SOCKS5 代理连接目标失败（code=0x${(replyBuf[1] ?? 0xff).toString(16)}）`,
      );
    }
    if (url.protocol === "https:") {
      return await upgradeToTls({
        socket: rawSocket,
        servername: ipVersion ? undefined : targetHost,
        deadline,
        signal,
      });
    }
    return rawSocket;
  } catch (error) {
    rawSocket.destroy();
    throw error;
  }
}

const defaultFetch = globalThis.fetch;

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 ChisaBot-LinkPreview/0.1";

async function defaultResolve(hostname: string) {
  return (await dnsLookup(hostname, { all: true, verbatim: true })).map(
    (a) => ({ address: a.address, family: a.family }),
  );
}

/** 解析并检查一个主机名，返回钉死要连的地址；任何一个解析结果是内网都整体拒绝。 */
export async function resolvePublic(
  hostname: string,
  options: Pick<
    GuardedFetchOptions,
    "resolve" | "isBlocked" | "allowFakeIpForHostnames" | "env"
  > = {},
): Promise<{ address: string; family: number }> {
  const blocked = options.isBlocked ?? isBlockedAddress;
  const bare = hostname.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const literal = isIP(bare);
  const addresses = literal
    ? [{ address: bare, family: literal }]
    : await (options.resolve ?? defaultResolve)(bare);
  const allowFakeIp =
    !literal &&
    blocked === isBlockedAddress &&
    shouldAllowFakeIpForHostnames(options.allowFakeIpForHostnames, options.env);
  const hit = addresses.find((a) => {
    if (!blocked(a.address)) return false;
    if (allowFakeIp && isFakeIpAddress(a.address)) return false;
    return true;
  });
  if (hit) {
    if (!literal && isFakeIpAddress(hit.address)) {
      denySsrf("不能访问内网地址（域名解析到了代理 Fake-IP 网段）");
    }
    denySsrf();
  }
  const primary = addresses[0];
  if (!primary) return denySsrf("域名解析不到地址");
  return primary;
}

/** DNS shares the request's deadline and cancellation; a late result must not start a connection. */
function resolveForRequest(
  hostname: string,
  options: GuardedFetchOptions,
  deadline: number,
): Promise<{ address: string; family: number }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error("已取消"));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("请求超时"));
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("已取消"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("请求超时"));
    }, remaining);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    resolvePublic(hostname, options).then(
      (address) => {
        cleanup();
        resolve(address);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function decoderFor(encoding: string | undefined) {
  const e = (encoding ?? "").trim().toLowerCase();
  if (e === "gzip" || e === "x-gzip") return createGunzip();
  if (e === "deflate") return createInflate();
  if (e === "br") return createBrotliDecompress();
  return null;
}

type Hop = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  truncated: boolean;
  location?: string;
};

type HopResponse = Readable & Pick<IncomingMessage, "headers" | "statusCode">;

function flatHeaders(message: HopResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(message.headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : String(value);
  }
  return out;
}

type HopTransport =
  | { kind: "direct"; pinned: { address: string; family: number } }
  | { kind: "tunnel"; socket: Socket | TLSSocket }
  | { kind: "http-proxy"; proxy: ParsedProxy };

async function prepareHopTransport(params: {
  url: URL;
  proxy: ParsedProxy | null;
  resolvePinned: () => Promise<{ address: string; family: number }>;
  deadline: number | undefined;
  signal: AbortSignal | undefined;
}): Promise<HopTransport> {
  if (!params.proxy) {
    return { kind: "direct", pinned: await params.resolvePinned() };
  }
  if (params.proxy.protocol === "socks5") {
    const socket = await openSocks5Tunnel(
      params.url,
      params.proxy,
      params.deadline,
      params.signal,
    );
    return { kind: "tunnel", socket };
  }
  if (params.url.protocol === "https:") {
    const socket = await openHttpConnectTunnel(
      params.url,
      params.proxy,
      params.deadline,
      params.signal,
    );
    return { kind: "tunnel", socket };
  }
  return { kind: "http-proxy", proxy: params.proxy };
}

class OneShotTunnelAgent extends HttpAgent {
  private readonly tunnelSocket: Socket | TLSSocket;
  constructor(socket: Socket | TLSSocket) {
    super({ keepAlive: false });
    this.tunnelSocket = socket;
  }
  override createConnection(): Socket {
    return this.tunnelSocket as Socket;
  }
}

type HopRequest = {
  on(event: "error", listener: (error: Error) => void): void;
  end(body?: GuardedFetchOptions["body"]): void;
  destroy(): void;
};

function sendViaTransport(
  url: URL,
  transport: HopTransport,
  method: string,
  headers: Record<string, string>,
  onResponse: (res: HopResponse) => void,
): HopRequest {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (transport.kind === "tunnel") {
    if (process.versions.bun) {
      const { socket } = transport;
      const client = new TunnelClient(url.origin, {
        pipelining: 0,
        headersTimeout: 0,
        bodyTimeout: 0,
        connect: (_, callback) => {
          queueMicrotask(() => {
            if (socket.destroyed) callback(new Error("代理连接已关闭"), null);
            else callback(null, socket);
          });
        },
      });
      const events = new EventEmitter();
      return Object.assign(events, {
        destroy() {
          socket.destroy();
          void client.destroy();
        },
        end(body?: GuardedFetchOptions["body"]) {
          void client
            .request({
              path: `${url.pathname}${url.search}`,
              method,
              headers,
              body,
              idempotent: false,
            })
            .then(({ statusCode, headers, body }) => {
              void client.close();
              onResponse(Object.assign(body, { statusCode, headers }));
            })
            .catch((error) => {
              void client.destroy();
              events.emit("error", error);
            });
        },
      });
    }
    const req = httpRequest(
      {
        protocol: "http:",
        hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: new OneShotTunnelAgent(transport.socket),
      },
      onResponse,
    );
    req.once("socket", (socket) => {
      queueMicrotask(() => {
        if (!socket.destroyed) socket.resume();
      });
    });
    return req;
  }
  if (transport.kind === "http-proxy") {
    const { proxy } = transport;
    const send = proxy.protocol === "https" ? httpsRequest : httpRequest;
    const authHeader = proxyBasicAuthHeader(proxy);
    const proxyHeaders: Record<string, string> = {
      ...headers,
      host: url.host,
      ...(authHeader ? { "proxy-authorization": authHeader } : {}),
    };
    return send(
      {
        protocol: proxy.protocol === "https" ? "https:" : "http:",
        hostname: proxy.host,
        port: proxy.port,
        path: `${url.origin}${url.pathname}${url.search}`,
        method,
        headers: proxyHeaders,
        agent: false,
        ...(proxy.protocol === "https" && !isIP(proxy.host)
          ? { servername: proxy.host }
          : {}),
      },
      onResponse,
    );
  }
  const { pinned } = transport;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return send(
    {
      protocol: url.protocol,
      hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      agent: false,
      servername: isIP(hostname) ? undefined : hostname,
      // 钉死：不管系统 DNS 现在说什么，只连刚才检查过的地址。
      lookup: ((
        _host: string,
        opts: { all?: boolean } | undefined,
        cb: (...args: unknown[]) => void,
      ) => {
        const callback =
          typeof opts === "function"
            ? (opts as (...args: unknown[]) => void)
            : cb;
        if (typeof opts === "object" && opts?.all)
          callback(null, [
            { address: pinned.address, family: pinned.family },
          ]);
        else callback(null, pinned.address, pinned.family);
      }) as never,
    },
    onResponse,
  );
}

function oneHop(
  url: URL,
  transport: HopTransport,
  options: GuardedFetchOptions,
  deadline: number,
): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    const destroyTunnel = () => {
      if (transport.kind === "tunnel" && !transport.socket.destroyed) {
        transport.socket.destroy();
      }
    };
    if (options.signal?.aborted) {
      destroyTunnel();
      return reject(new Error("已取消"));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      destroyTunnel();
      return reject(new Error("请求超时"));
    }
    let settled = false;
    let activeRes: HopResponse | undefined;
    let activeDecoder: ReturnType<typeof decoderFor> | undefined;
    const teardownStream = () => {
      if (activeRes && activeDecoder) {
        activeRes.unpipe(activeDecoder);
      }
      activeDecoder?.destroy();
      activeRes?.destroy();
      activeDecoder = undefined;
      activeRes = undefined;
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const req = sendViaTransport(
      url,
      transport,
      (options.method ?? "GET").toUpperCase(),
      {
        "user-agent": DEFAULT_UA,
        accept:
          "text/html,application/xhtml+xml;q=0.9,image/*;q=0.8,*/*;q=0.5",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        "accept-encoding": "gzip, deflate, br",
        ...options.headers,
        host: url.host,
        connection: "close",
      },
      (res) => {
        const headers = flatHeaders(res);
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && headers.location) {
          res.destroy();
          return finish(() =>
            resolve({
              status,
              headers,
              body: Buffer.alloc(0),
              truncated: false,
              location: headers.location,
            }),
          );
        }
        const decoder = decoderFor(headers["content-encoding"]);
        activeRes = res;
        activeDecoder = decoder;
        const stream = decoder ? res.pipe(decoder) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const stopAt = Math.min(
          options.stopAfterBytes ?? options.maxBytes,
          options.maxBytes,
        );
        const onStreamError = (error: Error) => {
          teardownStream();
          req.destroy();
          finish(() =>
            chunks.length
              ? resolve({
                  status,
                  headers,
                  body: Buffer.concat(chunks),
                  truncated: true,
                })
              : reject(error),
          );
        };
        if (decoder) {
          res.on("error", onStreamError);
        }
        stream.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > stopAt) {
            chunks.push(
              chunk.subarray(0, Math.max(0, chunk.length - (size - stopAt))),
            );
            truncated = size > options.maxBytes || stopAt < options.maxBytes;
            teardownStream();
            req.destroy();
            return finish(() =>
              resolve({
                status,
                headers,
                body: Buffer.concat(chunks),
                truncated,
              }),
            );
          }
          chunks.push(chunk);
        });
        stream.on("end", () =>
          finish(() =>
            resolve({
              status,
              headers,
              body: Buffer.concat(chunks),
              truncated,
            }),
          ),
        );
        stream.on("error", onStreamError);
      },
    );
    const timer = setTimeout(() => {
      teardownStream();
      req.destroy();
      destroyTunnel();
      finish(() => reject(new Error("请求超时")));
    }, remaining);
    const onAbort = () => {
      teardownStream();
      req.destroy();
      destroyTunnel();
      finish(() => reject(new Error("已取消")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (error) => {
      destroyTunnel();
      finish(() => reject(error));
    });
    const method = (options.method ?? "GET").toUpperCase();
    if (options.body !== undefined && method !== "GET" && method !== "HEAD") {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

async function oneHopViaFetch(
  url: URL,
  customFetch: typeof fetch,
  options: GuardedFetchOptions,
  deadline: number,
): Promise<Hop> {
  const remaining = deadline - Date.now();
  if (options.signal?.aborted) throw new Error("已取消");
  if (remaining <= 0) throw new Error("请求超时");
  const timeoutSignal = AbortSignal.timeout(remaining);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  const method = (options.method ?? "GET").toUpperCase();
  const redirectInit: RequestRedirect =
    options.redirectMode === "error" ? "error" : "manual";
  const res = await customFetch(url.toString(), {
    method,
    headers: options.headers,
    body:
      options.body !== undefined && method !== "GET" && method !== "HEAD"
        ? (options.body as BodyInit)
        : undefined,
    redirect: redirectInit,
    signal,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const status = res.status;
  if (options.redirectMode === "error" && status >= 300 && status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Redirect refused by redirectMode=error (HTTP ${status})`);
  }
  if (status >= 300 && status < 400 && headers.location) {
    await res.body?.cancel().catch(() => {});
    return {
      status,
      headers,
      body: Buffer.alloc(0),
      truncated: false,
      location: headers.location,
    };
  }
  const stopAt = Math.min(
    options.stopAfterBytes ?? options.maxBytes,
    options.maxBytes,
  );
  let body: Buffer;
  let truncated = false;
  if (!res.body) {
    body = Buffer.alloc(0);
  } else {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > stopAt) {
          const keep = chunk.length - (total - stopAt);
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          truncated = true;
          break;
        }
        chunks.push(chunk);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    body = Buffer.concat(chunks, Math.min(total, stopAt));
  }
  return {
    status,
    headers,
    body,
    truncated,
  };
}

function stripHeadersCaseInsensitive(
  headers: Record<string, string> | undefined,
  namesLower: readonly string[],
) {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    if (namesLower.includes(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

/** 只连公网、钉死 IP、逐跳检查重定向。默认 GET；可传 method/body。被拦时抛 {@link BlockedUrlError}。 */
export async function guardedFetch(
  raw: string,
  options: GuardedFetchOptions,
): Promise<GuardedResponse> {
  const deadline = Date.now() + options.timeoutMs;
  const maxRedirects = options.maxRedirects ?? 4;
  let current = raw;
  let currentMethod = (options.method ?? "GET").toUpperCase();
  let currentBody = options.body;
  const currentHeaders: Record<string, string> | undefined = options.headers
    ? { ...options.headers }
    : undefined;
  const effectiveFetch = options.fetchImpl ?? globalThis.fetch;
  const useCustomFetch =
    effectiveFetch !== defaultFetch && !options.resolve && !options.isBlocked;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // 内网放行只抵自己配的那一跳：一旦重定向，目标回到普通（纯公网）政策重新判——
    // 否则内网端点 302 一下就能把请求带进任意内网地址（审计 #467 r2）。
    const hopPrivate = options.allowPrivate === true && hop === 0;
    const verdict = checkPublicUrl(current, {
      allowPrivate: hopPrivate,
    });
    if (!verdict.ok) denySsrf(verdict.reason);
    const isBlocked =
      options.isBlocked ??
      (hopPrivate ? isBlockedAddressAllowPrivate : isBlockedAddress);
    const hopOptions: GuardedFetchOptions = {
      ...options,
      method: currentMethod,
      body: currentBody,
      headers: currentHeaders,
    };
    const result = useCustomFetch
      ? await oneHopViaFetch(verdict.url, effectiveFetch, hopOptions, deadline)
      : await oneHop(
          verdict.url,
          await prepareHopTransport({
            url: verdict.url,
            proxy: selectProxyForHop(verdict.url, options),
            resolvePinned: () =>
              resolveForRequest(
                verdict.url.hostname,
                {
                  ...options,
                  isBlocked,
                },
                deadline,
              ),
            deadline,
            signal: options.signal,
          }),
          hopOptions,
          deadline,
        );
    if (options.redirectMode === "error" && result.status >= 300 && result.status < 400) {
      throw new Error(`Redirect refused by redirectMode=error (HTTP ${result.status})`);
    }
    if (result.location) {
      if (options.manualRedirect || options.redirectMode === "manual") {
        return {
          url: verdict.url.toString(),
          status: result.status,
          headers: result.headers,
          contentType: (result.headers["content-type"] ?? "").toLowerCase(),
          body: result.body,
          truncated: result.truncated,
        };
      }
      const nextUrl = new URL(result.location, verdict.url);
      if (nextUrl.origin !== verdict.url.origin) {
        stripHeadersCaseInsensitive(currentHeaders, [
          "authorization",
          "cookie",
          "proxy-authorization",
          "x-api-key",
          "x-subscription-token",
        ]);
      }
      if (
        (result.status === 303 && currentMethod !== "HEAD") ||
        ((result.status === 301 || result.status === 302) &&
          currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
        stripHeadersCaseInsensitive(currentHeaders, [
          "content-type",
          "content-length",
          "transfer-encoding",
        ]);
      }
      current = nextUrl.toString();
      continue;
    }
    return {
      url: verdict.url.toString(),
      status: result.status,
      headers: result.headers,
      contentType: (result.headers["content-type"] ?? "").toLowerCase(),
      body: result.body,
      truncated: result.truncated,
    };
  }
  throw new Error("重定向次数太多");
}

function toStandardResponse(
  method: string | undefined,
  res: GuardedResponse,
): Response {
  const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
  const noBody =
    method?.toUpperCase() === "HEAD" ||
    status === 204 ||
    status === 205 ||
    status === 304;
  const bodyView = noBody
    ? null
    : res.body.buffer instanceof ArrayBuffer
      ? new Uint8Array(res.body.buffer, res.body.byteOffset, res.body.byteLength)
      : new Uint8Array(res.body);
  const response = new Response(bodyView, {
    status,
    headers: res.headers,
  });
  Object.defineProperty(response, "url", { value: res.url });
  return response;
}

/**
 * 执行一次 {@link guardedFetch} 并返回标准 `Response`；保留 `AbortError` / `TimeoutError` 语义，
 * 供需要 `Response` 接口的 OAuth、云盘等外部适配器复用（`maxRedirects` / `manualRedirect` 由调用方传入）。
 */
export async function guardedFetchResponse(
  raw: string,
  options: GuardedFetchOptions,
): Promise<Response> {
  try {
    const res = await guardedFetch(raw, options);
    return toStandardResponse(options.method, res);
  } catch (error) {
    if (
      options.signal?.aborted ||
      (error instanceof Error &&
        (error.name === "AbortError" || error.message === "已取消"))
    ) {
      const aborted = new Error("The operation was aborted");
      aborted.name = "AbortError";
      throw aborted;
    }
    if (error instanceof Error && error.message === "请求超时") {
      const timeout = new Error(error.message);
      timeout.name = "TimeoutError";
      throw timeout;
    }
    throw error;
  }
}

async function normalizeRequestBody(
  rawBody: unknown,
): Promise<string | Buffer | Uint8Array | undefined> {
  if (typeof rawBody === "string") return rawBody;
  if (rawBody instanceof URLSearchParams) return rawBody.toString();
  if (rawBody instanceof Uint8Array) {
    return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  }
  if (rawBody instanceof ArrayBuffer) return Buffer.from(rawBody);
  if (rawBody instanceof Blob) return Buffer.from(await rawBody.arrayBuffer());
  if (rawBody != null) {
    throw new TypeError("guarded fetch 不支持这种请求体");
  }
  return undefined;
}

function signalAbortError(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const aborted = new Error("The operation was aborted");
  aborted.name = "AbortError";
  return aborted;
}

function timeoutError(message = "请求超时"): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

export type GuardedStreamFetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** Optional deadline covering DNS resolution and response headers (not the stream body lifetime). */
  connectTimeoutMs?: number;
  allowPrivate?: boolean;
  allowFakeIpForHostnames?: boolean;
  proxy?: string | false;
  env?: Readonly<Record<string, string | undefined>>;
  resolve?: GuardedFetchOptions["resolve"];
  isBlocked?: (address: string) => boolean;
};

/**
 * 发起单跳 DNS 钉死的流式 HTTP/HTTPS 请求，返回标准 `Response`（`body` 为实时 `ReadableStream`），
 * 供 SSE / AG-UI 等流式消费方使用。不自动跟随重定向（3xx 原样返回，由调用方逐跳检查）。
 * URL 或解析出的任意 IP 被拦时抛 {@link BlockedUrlError}。
 */
export async function guardedFetchStream(
  raw: string,
  options: GuardedStreamFetchOptions = {},
): Promise<Response> {
  if (options.signal?.aborted) throw signalAbortError(options.signal);

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    denySsrf("不是有效的网址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    denySsrf("只支持 http / https 网址");
  }
  if (url.username || url.password) {
    denySsrf("网址里不能带账号密码");
  }

  const allowPrivate = options.allowPrivate === true;
  const isBlocked =
    options.isBlocked ??
    (allowPrivate ? isBlockedAddressAllowPrivate : isBlockedAddress);
  const bare = url.hostname.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (isIP(bare)) {
    if (isBlocked(bare)) denySsrf("不能访问内网地址");
  } else {
    const blockedHost = allowPrivate
      ? isBlockedHostnameAllowPrivate(url.hostname)
      : isBlockedHostname(url.hostname);
    if (blockedHost) denySsrf("不能访问内网地址");
  }

  const method = (options.method ?? "GET").toUpperCase();
  const body =
    options.body !== undefined &&
    options.body !== null &&
    method !== "GET" &&
    method !== "HEAD"
      ? await normalizeRequestBody(options.body)
      : undefined;

  const deadline =
    options.connectTimeoutMs !== undefined
      ? Date.now() + options.connectTimeoutMs
      : undefined;

  let transport: HopTransport;
  try {
    transport = await prepareHopTransport({
      url,
      proxy: selectProxyForHop(url, options),
      deadline,
      signal: options.signal,
      resolvePinned: () =>
        new Promise<{ address: string; family: number }>((resolve, reject) => {
          if (options.signal?.aborted) {
            return reject(signalAbortError(options.signal));
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cleanup = () => {
            if (timer !== undefined) clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
          };
          const onAbort = () => {
            cleanup();
            reject(signalAbortError(options.signal));
          };
          if (deadline !== undefined) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              cleanup();
              return reject(timeoutError());
            }
            timer = setTimeout(() => {
              cleanup();
              reject(timeoutError());
            }, remaining);
          }
          options.signal?.addEventListener("abort", onAbort, { once: true });
          resolvePublic(url.hostname, {
            ...(options.resolve ? { resolve: options.resolve } : {}),
            ...(options.allowFakeIpForHostnames !== undefined
              ? { allowFakeIpForHostnames: options.allowFakeIpForHostnames }
              : {}),
            ...(options.env ? { env: options.env } : {}),
            isBlocked,
          }).then(
            (address) => {
              cleanup();
              resolve(address);
            },
            (error) => {
              cleanup();
              reject(error);
            },
          );
        }),
    });
  } catch (error) {
    if (
      options.signal?.aborted ||
      (error instanceof Error && error.message === "已取消")
    ) {
      throw signalAbortError(options.signal);
    }
    if (error instanceof Error && error.message === "请求超时") {
      throw timeoutError();
    }
    throw error;
  }

  if (options.signal?.aborted) {
    if (transport.kind === "tunnel" && !transport.socket.destroyed) {
      transport.socket.destroy();
    }
    throw signalAbortError(options.signal);
  }

  const reqHeaders: Record<string, string> = {};
  let hasAcceptEncoding = false;
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      const lower = key.toLowerCase();
      if (lower === "host" || lower === "connection") continue;
      if (lower === "accept-encoding") hasAcceptEncoding = true;
      reqHeaders[key] = value;
    }
  }
  if (!hasAcceptEncoding) reqHeaders["accept-encoding"] = "identity";
  reqHeaders.host = url.host;
  // agent: false never pools sockets, so request connection close to avoid hanging sockets.
  reqHeaders.connection = "close";

  return new Promise<Response>((resolve, reject) => {
    const destroyTunnel = () => {
      if (transport.kind === "tunnel" && !transport.socket.destroyed) {
        transport.socket.destroy();
      }
    };
    if (options.signal?.aborted) {
      destroyTunnel();
      return reject(signalAbortError(options.signal));
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearConnectWait = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onPreResponseAbort);
    };

    const failBeforeResponse = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearConnectWait();
      destroyTunnel();
      reject(error);
    };

    const req = sendViaTransport(url, transport, method, reqHeaders, (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        settled = true;
        clearConnectWait();

        const rawStatus = res.statusCode ?? 502;
        const status = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const part of value) responseHeaders.append(name, part);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }

        const empty =
          method === "HEAD" ||
          status === 204 ||
          status === 205 ||
          status === 304;
        if (empty) {
          res.resume();
          const response = new Response(null, {
            status,
            headers: responseHeaders,
          });
          Object.defineProperty(response, "url", { value: url.toString() });
          resolve(response);
          return;
        }

        const decoder = decoderFor(
          typeof res.headers["content-encoding"] === "string"
            ? res.headers["content-encoding"]
            : undefined,
        );
        if (decoder) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
        }
        const stream = decoder ? res.pipe(decoder) : res;
        let streamClosed = false;
        let detachAbort = () => {};

        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            const onStreamAbort = () => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              stream.destroy();
              res.destroy();
              req.destroy();
              try {
                controller.error(signalAbortError(options.signal));
              } catch {
                // Controller already closed or errored.
              }
            };
            detachAbort = () => {
              options.signal?.removeEventListener("abort", onStreamAbort);
            };
            if (options.signal?.aborted) {
              onStreamAbort();
              return;
            }
            options.signal?.addEventListener("abort", onStreamAbort, {
              once: true,
            });
            stream.on("data", (chunk: Buffer) => {
              if (streamClosed) return;
              try {
                controller.enqueue(
                  new Uint8Array(
                    chunk.buffer,
                    chunk.byteOffset,
                    chunk.byteLength,
                  ),
                );
                if (
                  controller.desiredSize !== null &&
                  controller.desiredSize <= 0
                ) {
                  stream.pause();
                }
              } catch {
                streamClosed = true;
                detachAbort();
                stream.destroy();
                res.destroy();
                req.destroy();
              }
            });
            stream.on("end", () => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              try {
                controller.close();
              } catch {
                // Controller already closed.
              }
            });
            stream.on("error", (error: Error) => {
              if (streamClosed) return;
              streamClosed = true;
              detachAbort();
              try {
                controller.error(error);
              } catch {
                // Controller already errored.
              }
            });
          },
          pull() {
            if (!streamClosed) stream.resume();
          },
          cancel() {
            streamClosed = true;
            detachAbort();
            stream.destroy();
            res.destroy();
            req.destroy();
          },
        });

        const response = new Response(readable, {
          status,
          headers: responseHeaders,
        });
        Object.defineProperty(response, "url", { value: url.toString() });
        resolve(response);
      },
    );

    const onPreResponseAbort = () => {
      req.destroy();
      failBeforeResponse(signalAbortError(options.signal));
    };

    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        req.destroy();
        return failBeforeResponse(timeoutError());
      }
      timer = setTimeout(() => {
        req.destroy();
        failBeforeResponse(timeoutError());
      }, remaining);
    }

    options.signal?.addEventListener("abort", onPreResponseAbort, {
      once: true,
    });
    req.on("error", (error) => failBeforeResponse(error));
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

/**
 * 把 {@link guardedFetch} 包成标准 fetch 的形状（`(url, init) => Promise<Response>`），给 IM 适配器、
 * 扫码登录这类「本来就该用 fetch」的调用方换底（RV-01）：DNS 解析 → 全部公网 → 钉死 IP → 逐跳检查
 * 重定向，和裸 fetch 的行为差异只剩「连不出去的内网地址直接拒」。
 *
 * `timeoutMs` 是兜底上限——调用方自己的 `init.signal`（AbortSignal.timeout 之类）决定真实时限；
 * 因 init.signal 中止时抛 `AbortError`，和长轮询适配器靠 abort 结束一轮等待的用法兼容。
 */
export function createGuardedFetchLike(defaults: {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects?: number;
  resolve?: GuardedFetchOptions["resolve"];
  isBlocked?: (address: string) => boolean;
  allowPrivate?: boolean;
}): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const body = await normalizeRequestBody(init.body);
    return guardedFetchResponse(String(input), {
      method: init.method ?? "GET",
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      signal: init.signal ?? undefined,
      timeoutMs: defaults.timeoutMs,
      maxBytes: defaults.maxBytes,
      maxRedirects: defaults.maxRedirects,
      ...(defaults.resolve ? { resolve: defaults.resolve } : {}),
      ...(defaults.isBlocked ? { isBlocked: defaults.isBlocked } : {}),
      ...(defaults.allowPrivate ? { allowPrivate: true } : {}),
    });
  };
}
