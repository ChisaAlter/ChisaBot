#!/usr/bin/env node
/**
 * 上传扩展 ZIP 到 Chrome Web Store 并发布（PLAT-10）。
 * 环境变量：CHROME_WEBSTORE_CLIENT_ID / CHROME_WEBSTORE_CLIENT_SECRET / CHROME_WEBSTORE_REFRESH_TOKEN /
 * CHROME_WEBSTORE_EXTENSION_ID。
 */
import fs from "node:fs";

const zipPath = process.argv[2];
if (!zipPath || !fs.existsSync(zipPath)) {
  console.error("用法：node browser-extension/scripts/publish-store.mjs <zip>");
  process.exit(2);
}
const clientId = process.env.CHROME_WEBSTORE_CLIENT_ID || "";
const clientSecret = process.env.CHROME_WEBSTORE_CLIENT_SECRET || "";
const refreshToken = process.env.CHROME_WEBSTORE_REFRESH_TOKEN || "";
const extensionId = process.env.CHROME_WEBSTORE_EXTENSION_ID || "";
if (!clientId || !clientSecret || !refreshToken || !extensionId) {
  console.error("缺少 Chrome Web Store OAuth 凭据或扩展 ID");
  process.exit(2);
}

const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  }),
});
const tokenBody = await tokenResp.json();
if (!tokenResp.ok || !tokenBody.access_token) {
  throw new Error(`获取 Chrome Web Store token 失败：${JSON.stringify(tokenBody)}`);
}
const token = tokenBody.access_token;

const uploadResp = await fetch(
  `https://www.googleapis.com/upload/chromewebstore/v1.1/items/${encodeURIComponent(extensionId)}?uploadType=media`,
  {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "x-goog-api-version": "2",
      "content-type": "application/zip",
    },
    body: fs.readFileSync(zipPath),
  },
);
const uploadBody = await uploadResp.json();
if (!uploadResp.ok || !["SUCCESS", "NOT_FOUND"].includes(uploadBody.uploadState)) {
  throw new Error(`上传扩展失败：${JSON.stringify(uploadBody)}`);
}

const publishResp = await fetch(
  `https://www.googleapis.com/chromewebstore/v1.1/items/${encodeURIComponent(extensionId)}/publish?publishTarget=default`,
  {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-goog-api-version": "2",
      "content-length": "0",
    },
  },
);
const publishBody = await publishResp.json();
if (!publishResp.ok || publishBody.status?.some((s) => s !== "OK")) {
  throw new Error(`发布扩展失败：${JSON.stringify(publishBody)}`);
}
console.log(`Chrome Web Store 上传并发布完成：${extensionId}`);
