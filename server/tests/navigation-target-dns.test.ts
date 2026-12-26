import { describe, expect, test } from "bun:test";
import { checkNavigationTargetResolved } from "../src/computer/target";

const resolveTo =
  (...addresses: string[]) =>
  async () =>
    addresses;

describe("checkNavigationTargetResolved", () => {
  test("allows a public host that resolves to a public address", async () => {
    const verdict = await checkNavigationTargetResolved(
      "https://files.example.com/report",
      { resolve: resolveTo("93.184.216.34") },
    );
    expect(verdict.allowed).toBe(true);
  });

  test("refuses a public-looking name that resolves to loopback", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://files.example.com/",
      { resolve: resolveTo("127.0.0.1") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("refuses a name that resolves into a private range", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://files.example.com/",
      { resolve: resolveTo("10.0.0.5") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("refuses a name that resolves to link-local metadata", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://metadata.example.com/",
      { resolve: resolveTo("169.254.169.254") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("refuses IPv6 loopback from DNS", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://files.example.com/",
      { resolve: resolveTo("::1") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("refuses when any resolved address is private", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://files.example.com/",
      { resolve: resolveTo("93.184.216.34", "192.168.1.10") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("literal private addresses are still refused before DNS", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://127.0.0.1:5432/",
      { resolve: resolveTo("93.184.216.34") },
    );
    expect(verdict.allowed).toBe(false);
  });

  test("a name that does not resolve is left to the browser to fail on", async () => {
    const verdict = await checkNavigationTargetResolved(
      "https://nowhere.example.com/",
      {
        resolve: async () => {
          throw new Error("ENOTFOUND");
        },
      },
    );
    expect(verdict.allowed).toBe(true);
  });

  test("the private-host opt-in skips the DNS check", async () => {
    const verdict = await checkNavigationTargetResolved(
      "http://internal.corp/",
      { allowPrivateHosts: true, resolve: resolveTo("10.0.0.5") },
    );
    expect(verdict.allowed).toBe(true);
  });
});
