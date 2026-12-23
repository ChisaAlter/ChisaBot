#!/usr/bin/env node
/**
 * 上传 AAB 到 Google Play（PLAT-10）。
 * 环境变量：PLAY_SERVICE_ACCOUNT_JSON（服务账号 JSON 字符串）、PLAY_PACKAGE_NAME（默认 cn.ayase.chisabot）、
 * PLAY_TRACK（默认 internal）、PLAY_RELEASE_STATUS（默认 completed）。
 */
import crypto from "node:crypto";
import fs from "node:fs";

const aabPath = process.argv[2];
if (!aabPath || !fs.existsSync(aabPath)) {
  console.error("用法：node android/scripts/publish-play.mjs <path-to.aab>");
  process.exit(2);
}
const rawCreds = process.env.PLAY_SERVICE_ACCOUNT_JSON || "";
if (!rawCreds.trim()) {
  console.error("缺少 PLAY_SERVICE_ACCOUNT_JSON");
  process.exit(2);
}
const creds = JSON.parse(rawCreds);
const packageName = process.env.PLAY_PACKAGE_NAME || "cn.ayase.chisabot";
const track = process.env.PLAY_TRACK || "internal";
const releaseStatus = process.env.PLAY_RELEASE_STATUS || "completed";

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: creds.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(creds.private_key).toString("base64url");
  const assertion = `${unsigned}.${signature}`;
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const body = await resp.json();
  if (!resp.ok || !body.access_token) {
    throw new Error(`获取 Google OAuth token 失败：${JSON.stringify(body)}`);
  }
  return body.access_token;
}

async function api(token, url, init = {}) {
  const resp = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
  const text = await resp.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!resp.ok) {
    throw new Error(`Google Play API ${resp.status} ${url}：${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
  return body;
}

const token = await getAccessToken();
const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
const edit = await api(token, `${base}/edits`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});
const editId = edit.id;
if (!editId) throw new Error("创建 Google Play edit 失败：缺少 edit id");

const bundle = await api(
  token,
  `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`,
  {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: fs.readFileSync(aabPath),
  },
);
const versionCode = String(bundle.versionCode || process.env.PLAY_VERSION_CODE || "");
if (!versionCode) throw new Error("上传 AAB 后未返回 versionCode");

await api(token, `${base}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    track,
    releases: [{ versionCodes: [versionCode], status: releaseStatus }],
  }),
});
await api(token, `${base}/edits/${encodeURIComponent(editId)}:commit`, { method: "POST" });
console.log(`Google Play 上传完成：${packageName} versionCode=${versionCode} track=${track} status=${releaseStatus}`);
