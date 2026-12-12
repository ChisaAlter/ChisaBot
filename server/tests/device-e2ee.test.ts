import { describe, expect, test } from "bun:test";
import {
  isTailscaleHost,
  isTailscaleOrLanHost,
  isValidE2eePublicKey,
} from "../../shared/device-e2ee";

describe("device-e2ee validation helpers", () => {
  describe("isValidE2eePublicKey", () => {
    test("accepts valid base64url keys within length bounds and trims whitespace", () => {
      const minKey = "A".repeat(40);
      const x25519Key = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm01-_"; // 43 chars
      const p256Key = `${"aB0-_".repeat(17)}XY`; // 87 chars
      const maxKey = "z".repeat(128);

      expect(isValidE2eePublicKey(minKey)).toBe(true);
      expect(isValidE2eePublicKey(x25519Key)).toBe(true);
      expect(isValidE2eePublicKey(p256Key)).toBe(true);
      expect(isValidE2eePublicKey(maxKey)).toBe(true);
      expect(isValidE2eePublicKey(`  ${x25519Key}\n\t`)).toBe(true);
    });

    test("rejects keys outside length bounds, invalid characters, and non-strings", () => {
      expect(isValidE2eePublicKey("A".repeat(39))).toBe(false);
      expect(isValidE2eePublicKey("A".repeat(129))).toBe(false);
      expect(isValidE2eePublicKey(`${"A".repeat(42)}+`)).toBe(false);
      expect(isValidE2eePublicKey(`${"A".repeat(42)}/`)).toBe(false);
      expect(isValidE2eePublicKey(`${"A".repeat(42)}=`)).toBe(false);
      expect(isValidE2eePublicKey(`${"A".repeat(20)} ${"B".repeat(20)}`)).toBe(
        false,
      );
      expect(isValidE2eePublicKey("")).toBe(false);
      expect(isValidE2eePublicKey("   ")).toBe(false);
      expect(isValidE2eePublicKey(null)).toBe(false);
      expect(isValidE2eePublicKey(undefined)).toBe(false);
      expect(isValidE2eePublicKey(12345)).toBe(false);
      expect(isValidE2eePublicKey({})).toBe(false);
      expect(isValidE2eePublicKey(["A".repeat(43)])).toBe(false);
    });
  });

  describe("isTailscaleHost", () => {
    test("accepts Tailscale IPv4 CGNAT range, *.ts.net hostnames, and Tailscale IPv6", () => {
      expect(isTailscaleHost("100.64.0.0")).toBe(true);
      expect(isTailscaleHost("100.100.100.100")).toBe(true);
      expect(isTailscaleHost("100.127.255.255")).toBe(true);
      expect(isTailscaleHost("  100.64.1.2  ")).toBe(true);

      expect(isTailscaleHost("my-node.tail12345.ts.net")).toBe(true);
      expect(isTailscaleHost("MY-NODE.TS.NET")).toBe(true);
      expect(isTailscaleHost("  box.ts.net ")).toBe(true);

      expect(isTailscaleHost("fd7a:115c:a1e0::1")).toBe(true);
      expect(isTailscaleHost("[fd7a:115c:a1e0::ab12:3456]")).toBe(true);
      expect(isTailscaleHost(" [FD7A:115C:A1E0::1] ")).toBe(true);
    });

    test("rejects out-of-range IPv4, malformed addresses, bare .ts.net, and non-Tailscale hosts", () => {
      expect(isTailscaleHost("100.63.255.255")).toBe(false);
      expect(isTailscaleHost("100.128.0.0")).toBe(false);
      expect(isTailscaleHost("99.64.0.1")).toBe(false);
      expect(isTailscaleHost("100.64.0.256")).toBe(false);
      expect(isTailscaleHost("100.64.0")).toBe(false);
      expect(isTailscaleHost("100.64.0.1.2")).toBe(false);
      expect(isTailscaleHost("100.64.0.-1")).toBe(false);

      expect(isTailscaleHost(".ts.net")).toBe(false);
      expect(isTailscaleHost("ts.net")).toBe(false);
      expect(isTailscaleHost("example.notts.net")).toBe(false);

      expect(isTailscaleHost("fd7a:115c:a1e1::1")).toBe(false);
      expect(isTailscaleHost("::1")).toBe(false);
      expect(isTailscaleHost("fe80::1")).toBe(false);

      expect(isTailscaleHost("192.168.1.1")).toBe(false);
      expect(isTailscaleHost("localhost")).toBe(false);
      expect(isTailscaleHost("")).toBe(false);
      expect(isTailscaleHost("   ")).toBe(false);
    });
  });

  describe("isTailscaleOrLanHost", () => {
    test("accepts localhost, *.local, Tailscale hosts, private/loopback/link-local IPv4, and local IPv6", () => {
      expect(isTailscaleOrLanHost("localhost")).toBe(true);
      expect(isTailscaleOrLanHost("  LOCALHOST  ")).toBe(true);
      expect(isTailscaleOrLanHost("macbook.local")).toBe(true);
      expect(isTailscaleOrLanHost("NAS.LOCAL")).toBe(true);

      // Tailscale
      expect(isTailscaleOrLanHost("100.64.0.1")).toBe(true);
      expect(isTailscaleOrLanHost("node.ts.net")).toBe(true);
      expect(isTailscaleOrLanHost("[fd7a:115c:a1e0::1]")).toBe(true);

      // RFC1918, loopback, link-local IPv4 boundaries
      expect(isTailscaleOrLanHost("10.0.0.0")).toBe(true);
      expect(isTailscaleOrLanHost("10.255.255.255")).toBe(true);
      expect(isTailscaleOrLanHost("127.0.0.0")).toBe(true);
      expect(isTailscaleOrLanHost("127.0.0.1")).toBe(true);
      expect(isTailscaleOrLanHost("127.255.255.255")).toBe(true);
      expect(isTailscaleOrLanHost("172.16.0.0")).toBe(true);
      expect(isTailscaleOrLanHost("172.31.255.255")).toBe(true);
      expect(isTailscaleOrLanHost("192.168.0.0")).toBe(true);
      expect(isTailscaleOrLanHost("192.168.255.255")).toBe(true);
      expect(isTailscaleOrLanHost("169.254.0.0")).toBe(true);
      expect(isTailscaleOrLanHost("169.254.255.255")).toBe(true);

      // Local IPv6 (with and without brackets)
      expect(isTailscaleOrLanHost("::1")).toBe(true);
      expect(isTailscaleOrLanHost("[::1]")).toBe(true);
      expect(isTailscaleOrLanHost("fe80::1")).toBe(true);
      expect(isTailscaleOrLanHost("[FE80::1]")).toBe(true);
      expect(isTailscaleOrLanHost("fc00::1")).toBe(true);
      expect(isTailscaleOrLanHost("[fd12:3456:789a::1]")).toBe(true);
    });

    test("rejects public IPv4/IPv6, out-of-range boundaries, public domains, and empty strings", () => {
      expect(isTailscaleOrLanHost("9.255.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("11.0.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("126.255.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("128.0.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("172.15.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("172.32.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("192.167.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("192.169.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("169.253.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("169.255.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("100.63.255.255")).toBe(false);
      expect(isTailscaleOrLanHost("100.128.0.0")).toBe(false);
      expect(isTailscaleOrLanHost("8.8.8.8")).toBe(false);
      expect(isTailscaleOrLanHost("1.1.1.1")).toBe(false);
      expect(isTailscaleOrLanHost("192.168.1.256")).toBe(false);

      expect(isTailscaleOrLanHost("2001:4860:4860::8888")).toBe(false);
      expect(isTailscaleOrLanHost("[2001:db8::1]")).toBe(false);

      expect(isTailscaleOrLanHost("example.com")).toBe(false);
      expect(isTailscaleOrLanHost("notlocal")).toBe(false);
      expect(isTailscaleOrLanHost("")).toBe(false);
      expect(isTailscaleOrLanHost("   ")).toBe(false);
    });
  });
});
