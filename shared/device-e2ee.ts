/**
 * 设备局域网 / Tailscale 候选地址识别与 E2EE 公钥格式校验。
 */

const E2EE_PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{40,128}$/;

export function isValidE2eePublicKey(value: unknown): value is string {
  return typeof value === "string" && E2EE_PUBLIC_KEY_RE.test(value.trim());
}

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    octets.push(num);
  }
  return octets;
}

/** 判断主机名或 IP 是否属于 Tailscale（100.64.0.0/10、*.ts.net、fd7a:115c:a1e0::/48）。 */
export function isTailscaleHost(host: string): boolean {
  const clean = host.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!clean) return false;
  if (clean.endsWith(".ts.net") && clean.length > ".ts.net".length) {
    return true;
  }
  if (clean.startsWith("fd7a:115c:a1e0:")) {
    return true;
  }
  const v4 = parseIpv4Octets(clean);
  if (!v4) return false;
  const [a, b] = v4;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * 识别局域网、本机回环或 Tailscale 地址（10/8、172.16/12、192.168/16、100.64/10、*.ts.net、localhost、*.local）。
 */
export function isTailscaleOrLanHost(host: string): boolean {
  const clean = host.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".local")) return true;
  if (isTailscaleHost(clean)) return true;
  if (clean.includes(":")) {
    return (
      clean === "::1" ||
      clean.startsWith("fe80:") ||
      clean.startsWith("fc") ||
      clean.startsWith("fd")
    );
  }
  const v4 = parseIpv4Octets(clean);
  if (!v4) return false;
  const [a, b] = v4;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}
