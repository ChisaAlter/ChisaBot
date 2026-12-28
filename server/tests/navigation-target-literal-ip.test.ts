import { describe, expect, test } from "bun:test";
import {
  checkNavigationTarget,
  checkNavigationTargetResolved,
} from "../src/computer/target";

const resolveTo =
  (...addresses: string[]) =>
  async () =>
    addresses;

describe("checkNavigationTarget literal IP SSRF", () => {
  test.each([
    "http://10.0.0.5/",
    "http://172.16.0.1/",
    "http://172.31.255.255/",
    "http://192.168.1.1/",
    "http://127.0.0.1/",
    "http://169.254.169.254/",
    "http://169.254.170.2/",
    "http://100.64.0.1/",
    "http://100.100.100.200/",
    "http://0.0.0.0/",
    "http://192.0.0.1/",
    "http://192.0.2.1/",
    "http://192.88.99.1/",
    "http://198.18.0.1/",
    "http://198.51.100.1/",
    "http://203.0.113.1/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    "http://255.255.255.255/",
  ])("refuses private/reserved IPv4 literal %s", (url) => {
    expect(checkNavigationTarget(url).allowed).toBe(false);
  });

  test.each([
    "http://2130706433/",
    "http://0177.0.0.1/",
    "http://0x7f000001/",
    "http://0x7f.1/",
    "http://127.1/",
    "http://0/",
    "http://0xa9fea9fe/",
    "http://0x64400001/",
  ])("refuses non-canonical IPv4 spelling %s", (url) => {
    expect(checkNavigationTarget(url).allowed).toBe(false);
  });

  test.each([
    "http://[::1]/",
    "http://[::]/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[fd00:ec2::254]/",
    "http://[2002:7f00:1::]/",
    "http://[2001::1]/",
    "http://[2001:db8::1]/",
    "http://[100::1]/",
    "http://[fec0::1]/",
    "http://[ff02::1]/",
    "http://[64:ff9b:1::a00:1]/",
  ])("refuses private/reserved IPv6 literal %s", (url) => {
    expect(checkNavigationTarget(url).allowed).toBe(false);
  });

  test.each([
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::ffff:0.0.0.0]/",
    "http://[::ffff:100.64.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::ffff:100.100.100.200]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b::6440:1]/",
    "http://[64:ff9b:1::6440:1]/",
    "http://[::ffff:0:10.0.0.1]/",
    "http://[::7f00:1]/",
  ])("refuses IPv6 literal embedding a private IPv4 %s", (url) => {
    expect(checkNavigationTarget(url).allowed).toBe(false);
  });

  test.each([
    "https://93.184.216.34/",
    "http://8.8.8.8/",
    "https://[2606:4700:4700::1111]/",
    "https://[::ffff:8.8.8.8]/",
    "https://example.com/",
  ])("allows public destination %s", (url) => {
    expect(checkNavigationTarget(url).allowed).toBe(true);
  });

  test("allowPrivateHosts still permits private literals but never metadata", () => {
    for (const url of [
      "http://10.0.0.5/",
      "http://127.0.0.1:5432/",
      "http://[::1]/",
      "http://localhost:3000/",
      "http://100.64.0.1/",
    ]) {
      expect(checkNavigationTarget(url, { allowPrivateHosts: true }).allowed).toBe(
        true,
      );
    }

    for (const url of [
      "http://169.254.169.254/",
      "http://169.254.170.2/",
      "http://100.100.100.200/",
      "http://[fd00:ec2::254]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:0:169.254.169.254]/",
      "http://[64:ff9b::a9fe:a9fe]/",
      "http://[64:ff9b:1::a9fe:a9fe]/",
      "http://metadata.google.internal/",
      "http://metadata.goog/",
    ]) {
      expect(checkNavigationTarget(url, { allowPrivateHosts: true }).allowed).toBe(
        false,
      );
    }
  });
});

describe("checkNavigationTargetResolved uses the same address rules", () => {
  test.each([
    "http://127.0.0.1:5432/",
    "http://100.64.0.1/",
    "http://[2002:7f00:1::]/",
    "http://[64:ff9b::a9fe:a9fe]/",
  ])("refuses literal %s before DNS", async (url) => {
    const verdict = await checkNavigationTargetResolved(url, {
      resolve: resolveTo("93.184.216.34"),
    });
    expect(verdict.allowed).toBe(false);
  });

  test.each([
    "100.64.0.1",
    "0.0.0.0",
    "192.0.2.1",
    "198.18.0.1",
    "2002:7f00:1::",
    "2001::1",
    "64:ff9b::a9fe:a9fe",
    "::ffff:100.100.100.200",
  ])("refuses a name resolving to %s", async (address) => {
    const verdict = await checkNavigationTargetResolved(
      "http://files.example.com/",
      { resolve: resolveTo(address) },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("allowPrivateHosts skips DNS for private names but still refuses metadata", async () => {
    const privateName = await checkNavigationTargetResolved(
      "http://internal.corp/",
      { allowPrivateHosts: true, resolve: resolveTo("10.0.0.5") },
    );
    expect(privateName.allowed).toBe(true);

    const metadata = await checkNavigationTargetResolved(
      "http://169.254.169.254/",
      { allowPrivateHosts: true, resolve: resolveTo("93.184.216.34") },
    );
    expect(metadata.allowed).toBe(false);
  });
});
