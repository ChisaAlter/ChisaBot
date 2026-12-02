import { host } from "nsh";

type HostSession = { origin: string; cookie: string };
export type JsonRecord = Record<string, unknown>;

function asJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function asSession(value: unknown): HostSession {
  const record = asJsonRecord(value);
  const origin =
    typeof record.origin === "string" ? record.origin.replace(/\/+$/, "") : "";
  const cookie = typeof record.cookie === "string" ? record.cookie : "";
  if (!origin) throw new Error("Android 壳没有提供服务器地址。");
  return { origin, cookie };
}

export async function session(): Promise<HostSession> {
  return asSession(
    await host.call("chisabot.auth.session", {}, { timeout: 8000 }),
  );
}

/** Fetch through NSH's native stack, explicitly carrying the Android shell's session cookie. */
export async function apiFetch(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const auth = await session();
  const headers = new Headers(init.headers);
  if (auth.cookie) headers.set("Cookie", auth.cookie);
  const response = await fetch(`${auth.origin}${path}`, { ...init, headers });
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length > 0) {
    host.post("chisabot.auth.setCookies", {
      origin: auth.origin,
      cookies: setCookies,
    });
  }
  return response;
}

export async function apiJson(
  path: string,
  init: Omit<RequestInit, "body"> & { body?: unknown } = {},
): Promise<JsonRecord> {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (body !== undefined && typeof body !== "string") {
    headers.set("content-type", "application/json");
    body = JSON.stringify(body);
  }
  const response = await apiFetch(path, {
    ...init,
    headers,
    body: body as BodyInit | null | undefined,
  });
  const text = await response.text();
  let json: JsonRecord = {};
  try {
    json = text ? asJsonRecord(JSON.parse(text)) : {};
  } catch {
    json = {};
  }
  if (!response.ok) {
    throw new Error(
      typeof json.error === "string" ? json.error : `HTTP ${response.status}`,
    );
  }
  return json;
}
