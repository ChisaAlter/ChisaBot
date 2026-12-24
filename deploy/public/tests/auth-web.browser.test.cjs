// Run with Playwright Chromium or installed Chrome: bun run test:auth-web
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright-core");

function resolveLaunchOptions() {
  const envPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath && existsSync(envPath)) {
    return { executablePath: envPath };
  }
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && existsSync(pwPath)) {
      return { executablePath: pwPath };
    }
  } catch {
    // Fall back to locally installed Chrome when Playwright Chromium is absent.
  }
  return { channel: "chrome" };
}

const origin = "https://gateway.test";
const web = join(__dirname, "../auth-web");
let browser;
before(async () => {
  browser = await chromium.launch(resolveLaunchOptions());
});
after(() => browser?.close());

async function openPage(t, width, height, options = {}) {
  const page = await browser.newPage({
    viewport: { width, height },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
    ...options,
  });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    switch (pathname) {
      case "/login":
        return route.fulfill({ path: join(web, "login.html") });
      case "/auth/login.css":
      case "/auth/login.js":
      case "/auth/workspace.js":
      case "/auth/brand/logo.png":
        return route.fulfill({ path: join(web, pathname.slice(6)) });
      case "/auth/session":
        return route.fulfill({ json: { authenticated: false } });
      default:
        return route.fulfill({ status: 404 });
    }
  });
  return page;
}

test("short screen keeps login visible and follows focus when the keyboard opens", async (t) => {
  const page = await openPage(t, 360, 640);
  await page.goto(`${origin}/login`);
  const submit = await page.locator("#login-submit").boundingBox();
  assert.ok(submit.y >= 0 && submit.y + submit.height <= 640);
  assert.equal(await page.locator(".orbit").isVisible(), false);
  const toggle = page.locator("#password-toggle");
  const { width, height } = await toggle.boundingBox();
  assert.ok(width >= 44 && height >= 44);
  await page.locator("#password").tap();
  await page.setViewportSize({ width: 360, height: 290 });
  await page.waitForFunction(() => {
    const field = document.activeElement;
    const rect = field.getBoundingClientRect();
    return (
      field.id === "password" && rect.top >= 0 && rect.bottom <= innerHeight
    );
  });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#password").getAttribute("type"), "text");
});

test("tablet keeps the entire illustration within its column", async (t) => {
  const page = await openPage(t, 768, 1024);
  await page.goto(`${origin}/login`);
  const brand = await page.locator(".brand").boundingBox();
  const orbit = await page.locator(".orbit").boundingBox();
  assert.ok(
    orbit.x >= brand.x && orbit.x + orbit.width <= brand.x + brand.width,
  );
  assert.ok((await page.locator("#username").boundingBox()).width >= 280);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    768,
  );
});

for (const client of ["chisabot", "openbot"]) {
  test(`${client} account control, business denial and session expiry`, async (t) => {
    const page = await openPage(t, 768, 1024);
    // Nginx injects the script into <head> before the client's marker is parsed.
    await page.route(`${origin}/chat*`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><head><script src="/auth/workspace.js"></script></head>
          <body><div hidden id="${client}-account-control"></div></body>`,
      }),
    );
    await page.route(`${origin}/api/*`, (route) =>
      route.fulfill({
        status: 401,
        json: route.request().url().endsWith("/me")
          ? { [`${client}AuthRequired`]: true }
          : { error: "denied" },
      }),
    );
    const next = "/chat?item=7#note";
    await page.goto(origin + next);
    assert.equal(await page.locator(".workspace-signout").count(), 0);
    const denial = await page.evaluate(async () =>
      (await fetch("/api/business")).json(),
    );
    assert.deepEqual(denial, { error: "denied" });
    assert.equal(page.url(), origin + next);
    await page.evaluate(() => {
      void fetch("/api/me");
    });
    await page.waitForURL(`${origin}/login?next=${encodeURIComponent(next)}`);
  });
}

test("login page follows browser language and stored locale", async (t) => {
  const enPage = await openPage(t, 768, 1024, { locale: "en-US" });
  await enPage.goto(`${origin}/login`);
  assert.equal(
    await enPage.evaluate(() => document.documentElement.lang),
    "en",
  );
  assert.equal(await enPage.title(), "Sign in · ChisaBot");
  assert.equal(
    await enPage.locator("#login-heading").textContent(),
    "Sign in to your workspace",
  );
  assert.equal(await enPage.locator("#submit-label").textContent(), "Sign in");
  assert.equal(
    await enPage.locator(".brand-footer").textContent(),
    "Chat · Collaborate · Create",
  );
  assert.equal(
    (await enPage.locator(".login-footer").textContent())
      .replace(/\s+/g, " ")
      .trim(),
    "ChisaBot Workspace Terms of Service Privacy Policy Help",
  );
  const noscript = await enPage.locator("noscript").textContent();
  assert.ok(noscript.includes("请启用浏览器的 JavaScript 后登录。"));
  assert.ok(noscript.includes("Enable JavaScript in your browser to sign in."));

  const zhPage = await openPage(t, 768, 1024, { locale: "zh-CN" });
  await zhPage.addInitScript(() => {
    window.localStorage.setItem("chisabot.locale", "zh-CN");
  });
  await zhPage.goto(`${origin}/login`);
  assert.equal(
    await zhPage.evaluate(() => document.documentElement.lang),
    "zh-CN",
  );
  assert.equal(
    await zhPage.locator("#login-heading").textContent(),
    "登录工作空间",
  );
  assert.equal(
    (await zhPage.locator(".login-footer").textContent())
      .replace(/\s+/g, " ")
      .trim(),
    "ChisaBot 工作空间 服务条款 隐私政策 帮助",
  );

  const storedEn = await openPage(t, 768, 1024, { locale: "zh-CN" });
  await storedEn.addInitScript(() => {
    window.localStorage.setItem("chisabot.locale", "en");
  });
  await storedEn.goto(`${origin}/login`);
  assert.equal(
    await storedEn.evaluate(() => document.documentElement.lang),
    "en",
  );
  assert.equal(
    await storedEn.locator("#login-heading").textContent(),
    "Sign in to your workspace",
  );
});
