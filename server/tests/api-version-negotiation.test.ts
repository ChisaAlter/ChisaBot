import { describe, expect, test } from "bun:test";
import {
  API_VERSION,
  isApiVersionCompatible,
  MIN_CLIENT_VERSION,
} from "../../shared/api-version";
import { parseBuildInfo, versionPayload } from "../src/build-info";

describe("API version negotiation", () => {
  test("version payload advertises apiVersion and minClientVersion", () => {
    const payload = versionPayload(
      parseBuildInfo({ version: "0.1.225", buildId: "test" }, "0.1.225"),
    );
    expect(payload.apiVersion).toBe(API_VERSION);
    expect(payload.minClientVersion).toBe(MIN_CLIENT_VERSION);
  });

  test("compatibility helper accepts supported versions and rejects future/invalid ones", () => {
    expect(isApiVersionCompatible(API_VERSION)).toBe(true);
    expect(isApiVersionCompatible(1)).toBe(true);
    expect(isApiVersionCompatible(API_VERSION + 1)).toBe(false);
    expect(isApiVersionCompatible(0)).toBe(false);
    expect(isApiVersionCompatible("1")).toBe(false);
    expect(isApiVersionCompatible(undefined)).toBe(false);
  });
});
