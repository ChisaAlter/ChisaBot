export const API_VERSION = 1;
export const MIN_API_VERSION = 1;
export const MIN_CLIENT_VERSION = "0.1.225";
export const API_VERSION_HEADER = "x-chisabot-api-version";
export const API_VERSION_QUERY_PARAM = "apiVersion";
export const API_VERSION_MEDIA_TYPE = "application/vnd.chisabot+json";
export const API_VERSION_VARY = "X-ChisaBot-Api-Version, Accept";

export type ApiVersionPolicy = {
  currentVersion: number;
  minVersion: number;
  supportedVersions: readonly number[];
  deprecatedVersions?: readonly number[];
  sunsetDates?: Readonly<Record<number, string>>;
};

export const API_VERSION_POLICY: ApiVersionPolicy = {
  currentVersion: API_VERSION,
  minVersion: MIN_API_VERSION,
  supportedVersions: [API_VERSION],
  deprecatedVersions: [],
  sunsetDates: {},
};

export type ApiVersionNegotiationSuccess = {
  ok: true;
  requested: number | null;
  version: number;
  deprecated: boolean;
  headers: Record<string, string>;
};

export type ApiVersionNegotiationFailure = {
  ok: false;
  requested: number | null;
  reason: "invalid_version" | "version_conflict" | "unsupported_version";
  status: 400 | 426;
  error: string;
  headers: Record<string, string>;
};

export type ApiVersionNegotiation =
  | ApiVersionNegotiationSuccess
  | ApiVersionNegotiationFailure;

export type ApiVersionRequest = {
  header(name: string): string | null | undefined;
  query(name: string): string | null | undefined;
};

export function isApiVersionCompatible(serverApiVersion: unknown): boolean {
  return (
    typeof serverApiVersion === "number" &&
    Number.isInteger(serverApiVersion) &&
    serverApiVersion >= 1 &&
    serverApiVersion <= API_VERSION
  );
}

function parseVersionToken(raw: string): number | "invalid" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) return "invalid";
  return value;
}

type AcceptVersions = {
  values: number[];
  invalid: boolean;
};

function parseAcceptVersions(raw: string | null | undefined): AcceptVersions {
  const values: number[] = [];
  let invalid = false;
  if (!raw) return { values, invalid };
  for (const part of raw.split(",")) {
    const [mediaTypeRaw, ...params] = part.split(";");
    const mediaType = (mediaTypeRaw ?? "").trim().toLowerCase();
    if (!mediaType) continue;
    const isChisabotMedia =
      mediaType === API_VERSION_MEDIA_TYPE ||
      mediaType === "application/json" ||
      mediaType.startsWith("application/vnd.chisabot");
    if (!isChisabotMedia) continue;
    const suffix = /^application\/vnd\.chisabot\.v(\d+)\+json$/.exec(mediaType);
    if (suffix?.[1]) {
      const parsed = parseVersionToken(suffix[1]);
      if (parsed === "invalid") invalid = true;
      else if (parsed !== null) values.push(parsed);
    }
    for (const param of params) {
      const [keyRaw, valueRaw] = param.split("=");
      const key = (keyRaw ?? "").trim().toLowerCase();
      if (key !== "version" && key !== "v") continue;
      const value = (valueRaw ?? "").trim().replace(/^"|"$/g, "");
      const parsed = parseVersionToken(value);
      if (parsed === "invalid") invalid = true;
      else if (parsed !== null) values.push(parsed);
    }
  }
  return { values, invalid };
}

function baseHeaders(policy: ApiVersionPolicy): Record<string, string> {
  return {
    "x-chisabot-api-version": String(policy.currentVersion),
    "x-chisabot-min-client-version": MIN_CLIENT_VERSION,
    "x-chisabot-supported-api-versions": policy.supportedVersions.join(","),
    vary: API_VERSION_VARY,
  };
}

function failure(
  policy: ApiVersionPolicy,
  reason: ApiVersionNegotiationFailure["reason"],
  status: 400 | 426,
  error: string,
  requested: number | null,
): ApiVersionNegotiationFailure {
  return {
    ok: false,
    requested,
    reason,
    status,
    error,
    headers: baseHeaders(policy),
  };
}

/**
 * Negotiate the API version from `X-ChisaBot-Api-Version`, the `apiVersion` query parameter, or
 * an `Accept` media type carrying `version=N` (e.g. `application/vnd.chisabot+json; version=1`).
 * Conflicting or malformed requests are rejected instead of silently picking one source.
 */
export function negotiateApiVersion(
  request: ApiVersionRequest,
  policy: ApiVersionPolicy = API_VERSION_POLICY,
): ApiVersionNegotiation {
  const invalidSources: string[] = [];
  const requested = new Map<number, string[]>();
  const add = (raw: string | null | undefined, source: string) => {
    if (raw === null || raw === undefined) return;
    const parsed = parseVersionToken(raw);
    if (parsed === null) return;
    if (parsed === "invalid") {
      invalidSources.push(source);
      return;
    }
    const sources = requested.get(parsed) ?? [];
    sources.push(source);
    requested.set(parsed, sources);
  };

  add(request.header(API_VERSION_HEADER), "header");
  add(request.query(API_VERSION_QUERY_PARAM), "query");
  const accept = parseAcceptVersions(request.header("accept"));
  if (accept.invalid) invalidSources.push("accept");
  for (const value of accept.values) {
    const sources = requested.get(value) ?? [];
    sources.push("accept");
    requested.set(value, sources);
  }

  if (invalidSources.length > 0) {
    return failure(
      policy,
      "invalid_version",
      400,
      `Invalid API version in ${[...new Set(invalidSources)].join(", ")}; expected a positive integer.`,
      null,
    );
  }
  if (requested.size > 1) {
    return failure(
      policy,
      "version_conflict",
      400,
      `Conflicting API versions requested: ${[...requested.keys()].sort((a, b) => a - b).join(", ")}.`,
      null,
    );
  }
  const requestedVersion =
    requested.size === 1 ? ([...requested.keys()][0] ?? null) : null;
  if (requestedVersion === null) {
    return {
      ok: true,
      requested: null,
      version: policy.currentVersion,
      deprecated: false,
      headers: baseHeaders(policy),
    };
  }
  if (
    requestedVersion > policy.currentVersion ||
    !policy.supportedVersions.includes(requestedVersion)
  ) {
    return failure(
      policy,
      "unsupported_version",
      426,
      `API version ${requestedVersion} is not supported; supported versions: ${policy.supportedVersions.join(", ")}.`,
      requestedVersion,
    );
  }
  const deprecated =
    policy.deprecatedVersions?.includes(requestedVersion) ?? false;
  const headers: Record<string, string> = {
    ...baseHeaders(policy),
    "x-chisabot-api-version": String(requestedVersion),
  };
  if (deprecated) {
    headers.deprecation = "true";
    headers["x-chisabot-api-version-deprecated"] = "true";
    headers.warning = `299 - "ChisaBot API v${requestedVersion} is deprecated; use v${policy.currentVersion}"`;
    const sunset = policy.sunsetDates?.[requestedVersion];
    if (sunset) headers.sunset = sunset;
  }
  return {
    ok: true,
    requested: requestedVersion,
    version: requestedVersion,
    deprecated,
    headers,
  };
}
