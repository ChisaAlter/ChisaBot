import { expect, test } from "bun:test";
import { needsChatCredential } from "../../shared/model-selection";
import { friendlyError } from "../src/lib/chat/friendly-error";

test("only a known missing built-in credential blocks a new turn", () => {
  const state = { available: true, missingCredential: true };
  const builtin = { effectiveTarget: "builtin", modelMode: "chisabot_catalog" };
  expect(needsChatCredential(state, builtin)).toBe(true);
  const dsh = { ...builtin, effectiveTarget: "dsh" };
  expect(needsChatCredential(state, dsh)).toBe(true);
  expect(needsChatCredential({ ...state, missingCredential: false }, dsh)).toBe(false);
  expect(needsChatCredential({ ...state, missingCredential: false }, builtin)).toBe(false);
  expect(needsChatCredential(state, undefined)).toBe(false);
  expect(needsChatCredential(state, { ...builtin, effectiveTarget: "instance:personal" })).toBe(false);
  expect(needsChatCredential(state, { ...builtin, modelMode: "provider_managed" })).toBe(false);
  expect(needsChatCredential({ ...state, available: false }, builtin)).toBe(false);
  expect(friendlyError("Model credential is not configured for Test.")).toMatchObject({
    retryable: false,
    settingsLink: { to: "/admin/models" },
  });
});
