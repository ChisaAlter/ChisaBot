(() => {
  const I18N_MESSAGES = {
    "zh-CN": {
      title: "登录 · ChisaBot",
      "brand.homeAria": "ChisaBot 登录首页",
      "brand.eyebrow": "你的 AI 工作空间",
      "brand.description": "管理对话、助手与任务。",
      "brand.footer": "对话 · 协作 · 创作",
      "login.eyebrow": "欢迎回来",
      "login.heading": "登录工作空间",
      "login.description": "使用你的账号继续。",
      "login.usernameLabel": "账号",
      "login.usernamePlaceholder": "请输入账号",
      "login.passwordLabel": "密码",
      "login.passwordPlaceholder": "请输入密码",
      "login.showPassword": "显示",
      "login.showPasswordAria": "显示密码",
      "login.hidePassword": "隐藏",
      "login.hidePasswordAria": "隐藏密码",
      "login.remember": "记住登录",
      "login.forgot": "忘记密码？",
      "login.submit": "登录",
      "login.submitting": "正在登录",
      "login.noscript": "请启用浏览器的 JavaScript 后登录。",
      "login.clientNote":
        "使用 ChisaBot 客户端（PC / Android）时，在客户端的登录页填写这个服务器地址即可。",
      "footer.workspace": "ChisaBot 工作空间",
      "footer.terms": "服务条款",
      "footer.privacy": "隐私政策",
      "footer.help": "帮助",
      "totp.label": "两步验证码",
      "totp.placeholder": "6 位验证码或备份码",
      "totp.submit": "验证并登录",
      "totp.back": "返回重新登录",
      "totp.eyebrow": "两步验证",
      "totp.heading": "输入验证码",
      "totp.description":
        "请输入身份验证器中的 6 位验证码，或使用一次性备份码。",
      "totp.verifying": "正在验证",
      "totp.rateLimited": "尝试次数较多，请稍后再试。",
      "totp.invalid": "验证码或备份码不正确，请重试。",
      "totp.failed": "暂时无法验证，请稍后重试。",
      "forgot.label": "账号",
      "forgot.placeholder": "请输入账号名",
      "forgot.submit": "发送重置链接",
      "forgot.back": "返回登录",
      "forgot.eyebrow": "找回密码",
      "forgot.heading": "重置密码",
      "forgot.description":
        "输入账号名，我们会把一次性重置链接发送到绑定邮箱。",
      "forgot.sending": "正在发送",
      "forgot.sent": "如果账号存在且绑定了邮箱，重置链接已发送。",
      "forgot.failed": "暂时无法发送重置链接，请稍后重试。",
      "invite.usernameLabel": "账号名",
      "invite.usernamePlaceholder": "以后用它登录，2–32 个字符",
      "invite.nameLabel": "怎么称呼你",
      "invite.namePlaceholder": "可选，机器人会这样叫你",
      "invite.passwordLabel": "密码",
      "invite.passwordPlaceholder": "至少 8 位",
      "invite.confirmLabel": "再输一次密码",
      "invite.confirmPlaceholder": "请再次输入密码",
      "invite.submit": "创建账号并登录",
      "invite.eyebrow": "邀请",
      "invite.opening": "正在打开邀请…",
      "invite.unavailable": "链接不可用",
      "invite.invalid": "邀请链接无效或已过期，请向管理员要一个新的。",
      "invite.resetEyebrow": "重置密码",
      "invite.resetHeading": "设置新密码",
      "invite.resetDescription":
        "账号：{username}。设好后旧密码和已登录的设备都会失效。",
      "invite.saveAndSignIn": "保存并登录",
      "invite.joinHeading": "加入 ChisaBot",
      "invite.joinDescription":
        "设一个账号名和密码，以后用它登录网页、PC 和手机客户端。",
      "invite.mismatch": "两次输入的密码不一样。",
      "invite.saving": "正在保存",
      "invite.saveFailed": "暂时无法保存，请稍后重试。",
      "error.credentials": "账号或密码不正确，请重新输入。",
      "error.rateLimited": "登录尝试次数较多，请稍后再试。",
      "error.expired": "登录请求已失效，请刷新页面后重试。",
      "error.loginFailed": "暂时无法登录，请稍后重试。",
      "error.timeout": "连接超时，请重试。",
      "error.network": "无法连接，请检查网络后重试。",
    },
    en: {
      title: "Sign in · ChisaBot",
      "brand.homeAria": "ChisaBot sign-in home",
      "brand.eyebrow": "Your AI workspace",
      "brand.description": "Manage conversations, assistants, and tasks.",
      "brand.footer": "Chat · Collaborate · Create",
      "login.eyebrow": "Welcome back",
      "login.heading": "Sign in to your workspace",
      "login.description": "Continue with your account.",
      "login.usernameLabel": "Account",
      "login.usernamePlaceholder": "Enter your account",
      "login.passwordLabel": "Password",
      "login.passwordPlaceholder": "Enter your password",
      "login.showPassword": "Show",
      "login.showPasswordAria": "Show password",
      "login.hidePassword": "Hide",
      "login.hidePasswordAria": "Hide password",
      "login.remember": "Remember me",
      "login.forgot": "Forgot password?",
      "login.submit": "Sign in",
      "login.submitting": "Signing in",
      "login.noscript": "Enable JavaScript in your browser to sign in.",
      "login.clientNote":
        "Using the ChisaBot desktop or Android app? Enter this server address on the app's sign-in page.",
      "footer.workspace": "ChisaBot Workspace",
      "footer.terms": "Terms of Service",
      "footer.privacy": "Privacy Policy",
      "footer.help": "Help",
      "totp.label": "Two-factor code",
      "totp.placeholder": "6-digit code or backup code",
      "totp.submit": "Verify and sign in",
      "totp.back": "Back to sign in",
      "totp.eyebrow": "Two-factor authentication",
      "totp.heading": "Enter your code",
      "totp.description":
        "Enter the 6-digit code from your authenticator app, or use a one-time backup code.",
      "totp.verifying": "Verifying",
      "totp.rateLimited": "Too many attempts. Please try again later.",
      "totp.invalid":
        "That code or backup code is incorrect. Please try again.",
      "totp.failed": "Unable to verify right now. Please try again later.",
      "forgot.label": "Account",
      "forgot.placeholder": "Enter your username",
      "forgot.submit": "Send reset link",
      "forgot.back": "Back to sign in",
      "forgot.eyebrow": "Password recovery",
      "forgot.heading": "Reset password",
      "forgot.description":
        "Enter your username and we'll send a one-time reset link to the email on file.",
      "forgot.sending": "Sending",
      "forgot.sent":
        "If the account exists and has an email on file, a reset link has been sent.",
      "forgot.failed":
        "Unable to send the reset link right now. Please try again later.",
      "invite.usernameLabel": "Username",
      "invite.usernamePlaceholder": "Used to sign in later, 2–32 characters",
      "invite.nameLabel": "What should we call you?",
      "invite.namePlaceholder": "Optional; bots will call you this",
      "invite.passwordLabel": "Password",
      "invite.passwordPlaceholder": "At least 8 characters",
      "invite.confirmLabel": "Confirm password",
      "invite.confirmPlaceholder": "Enter your password again",
      "invite.submit": "Create account and sign in",
      "invite.eyebrow": "Invitation",
      "invite.opening": "Opening invitation…",
      "invite.unavailable": "Link unavailable",
      "invite.invalid":
        "This invitation link is invalid or expired. Ask your administrator for a new one.",
      "invite.resetEyebrow": "Password reset",
      "invite.resetHeading": "Set a new password",
      "invite.resetDescription":
        "Account: {username}. After saving, the old password and signed-in devices will stop working.",
      "invite.saveAndSignIn": "Save and sign in",
      "invite.joinHeading": "Join ChisaBot",
      "invite.joinDescription":
        "Choose a username and password to sign in on the web, desktop, and mobile apps.",
      "invite.mismatch": "The passwords don't match.",
      "invite.saving": "Saving",
      "invite.saveFailed": "Unable to save right now. Please try again later.",
      "error.credentials": "Incorrect account or password. Please try again.",
      "error.rateLimited": "Too many sign-in attempts. Please try again later.",
      "error.expired":
        "Your sign-in request expired. Refresh the page and try again.",
      "error.loginFailed":
        "Unable to sign in right now. Please try again later.",
      "error.timeout": "The connection timed out. Please try again.",
      "error.network": "Unable to connect. Check your network and try again.",
    },
  };

  function normalizeLocale(value) {
    if (!value) return null;
    const normalized = String(value).trim().toLowerCase();
    if (
      normalized === "en" ||
      normalized.startsWith("en-") ||
      normalized.startsWith("en_")
    )
      return "en";
    if (
      normalized === "zh" ||
      normalized.startsWith("zh-") ||
      normalized.startsWith("zh_")
    )
      return "zh-CN";
    return null;
  }

  function readLocaleCookie() {
    try {
      for (const part of document.cookie ? document.cookie.split(";") : []) {
        const index = part.indexOf("=");
        if (index < 0) continue;
        if (part.slice(0, index).trim() !== "chisabot.locale") continue;
        return decodeURIComponent(part.slice(index + 1).trim());
      }
    } catch {
      // Cookies may be unavailable; fall back to browser languages.
    }
    return null;
  }

  function detectLocale() {
    try {
      const stored = normalizeLocale(
        window.localStorage.getItem("chisabot.locale"),
      );
      if (stored) return stored;
    } catch {
      // Storage may be blocked; continue with cookies and browser languages.
    }
    const fromCookie = normalizeLocale(readLocaleCookie());
    if (fromCookie) return fromCookie;
    const candidates = [
      ...(Array.isArray(navigator.languages) ? navigator.languages : []),
      navigator.language,
    ];
    for (const candidate of candidates) {
      const normalized = normalizeLocale(candidate);
      if (normalized) return normalized;
    }
    return "zh-CN";
  }

  const I18N_ENABLED = Boolean(document.body?.classList.contains("chisabot"));
  const locale = I18N_ENABLED ? detectLocale() : "zh-CN";
  const messages = I18N_MESSAGES[locale] || I18N_MESSAGES["zh-CN"];

  function tr(key, params) {
    const template = messages[key] || I18N_MESSAGES["zh-CN"][key] || key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      params[name] === undefined ? match : String(params[name]),
    );
  }

  function applyStaticTranslations() {
    if (!I18N_ENABLED) return;
    document.documentElement.lang = locale;
    for (const element of document.querySelectorAll("[data-i18n]")) {
      element.textContent = tr(element.getAttribute("data-i18n"));
    }
    for (const element of document.querySelectorAll(
      "[data-i18n-placeholder]",
    )) {
      element.setAttribute(
        "placeholder",
        tr(element.getAttribute("data-i18n-placeholder")),
      );
    }
    for (const element of document.querySelectorAll("[data-i18n-aria-label]")) {
      element.setAttribute(
        "aria-label",
        tr(element.getAttribute("data-i18n-aria-label")),
      );
    }
  }

  applyStaticTranslations();

  const form = document.getElementById("login-form");
  const username = document.getElementById("username");
  const password = document.getElementById("password");
  const remember = document.getElementById("remember");
  const toggle = document.getElementById("password-toggle");
  const submit = document.getElementById("login-submit");
  const submitLabel = document.getElementById("submit-label");
  const error = document.getElementById("login-error");
  const heading = document.getElementById("login-heading");
  const sectionLabel = document.querySelector(".section-label");
  const description = document.querySelector(".login-description");
  const totpForm = document.getElementById("totp-form");
  const totpCode = document.getElementById("totp-code");
  const totpError = document.getElementById("totp-error");
  const totpSubmit = document.getElementById("totp-submit");
  const totpLabel = document.getElementById("totp-label");
  const totpBack = document.getElementById("totp-back");
  const forgotLink = document.getElementById("forgot-link");
  const forgotForm = document.getElementById("forgot-form");
  const forgotUsername = document.getElementById("forgot-username");
  const forgotError = document.getElementById("forgot-error");
  const forgotNotice = document.getElementById("forgot-notice");
  const forgotSubmit = document.getElementById("forgot-submit");
  const forgotLabel = document.getElementById("forgot-label");
  const forgotBack = document.getElementById("forgot-back");
  let submitting = false;
  let pendingRemember = false;
  let pendingNext = "/";
  let totpBusy = false;
  let forgotBusy = false;

  function showPanel(panel) {
    form.hidden = panel !== "login";
    totpForm.hidden = panel !== "totp";
    forgotForm.hidden = panel !== "forgot";
    if (panel === "login") {
      sectionLabel.textContent = tr("login.eyebrow");
      heading.textContent = tr("login.heading");
      description.textContent = tr("login.description");
    } else if (panel === "totp") {
      sectionLabel.textContent = tr("totp.eyebrow");
      heading.textContent = tr("totp.heading");
      description.textContent = tr("totp.description");
    } else {
      sectionLabel.textContent = tr("forgot.eyebrow");
      heading.textContent = tr("forgot.heading");
      description.textContent = tr("forgot.description");
    }
  }

  function safeNext(value) {
    if (
      typeof value !== "string" ||
      !value.startsWith("/") ||
      value.startsWith("//") ||
      value.includes("\\")
    )
      return "/";
    try {
      const url = new URL(value, window.location.origin);
      if (
        url.origin !== window.location.origin ||
        url.pathname === "/login" ||
        url.pathname.startsWith("/auth/")
      )
        return "/";
      return url.pathname + url.search + url.hash;
    } catch {
      return "/";
    }
  }

  const next = safeNext(
    new URLSearchParams(window.location.search).get("next"),
  );

  function setError(message, invalidCredentials = false) {
    error.textContent = message;
    for (const input of [username, password]) {
      if (invalidCredentials) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    }
  }

  function setBusy(busy) {
    submitting = busy;
    submit.disabled = busy;
    submit.setAttribute("aria-busy", String(busy));
    submitLabel.textContent = busy
      ? tr("login.submitting")
      : tr("login.submit");
  }

  toggle.addEventListener("click", () => {
    const visible = password.type === "password";
    password.type = visible ? "text" : "password";
    toggle.textContent = visible
      ? tr("login.hidePassword")
      : tr("login.showPassword");
    toggle.setAttribute(
      "aria-label",
      visible ? tr("login.hidePasswordAria") : tr("login.showPasswordAria"),
    );
    toggle.setAttribute("aria-pressed", String(visible));
  });

  for (const input of [username, password]) {
    input.addEventListener("input", () => setError(""));
  }

  // The keyboard can shrink the viewport after the browser has focused the field.
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", () => {
    const field = document.activeElement;
    if (!field?.matches("body.chisabot .field input")) return;
    const { top, bottom } = field.getBoundingClientRect();
    if (
      top < viewport.offsetTop ||
      bottom > viewport.offsetTop + viewport.height
    )
      field.scrollIntoView({ block: "center" });
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    if (!form.reportValidity()) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch("/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          username: username.value.trim(),
          password: password.value,
          remember: remember.checked,
          next,
        }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true && data?.requiresTotp === true) {
        pendingRemember = remember.checked;
        pendingNext = next;
        password.value = "";
        setError("");
        showPanel("totp");
        totpCode.value = "";
        totpError.textContent = "";
        totpCode.focus();
        return;
      }
      if (response.ok && data?.ok === true) {
        password.value = "";
        window.location.replace(safeNext(data.next || next));
        return;
      }
      if (response.status === 401) {
        setError(tr("error.credentials"), true);
        password.focus();
        password.select();
      } else if (response.status === 429) {
        setError(tr("error.rateLimited"));
      } else if (response.status === 403) {
        setError(tr("error.expired"));
      } else {
        setError(tr("error.loginFailed"));
      }
    } catch (cause) {
      setError(
        cause?.name === "AbortError"
          ? tr("error.timeout")
          : tr("error.network"),
      );
    } finally {
      window.clearTimeout(timeout);
      setBusy(false);
    }
  });

  totpCode.addEventListener("input", () => {
    totpError.textContent = "";
  });
  totpBack.addEventListener("click", () => {
    showPanel("login");
    totpError.textContent = "";
    password.focus();
  });
  totpForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (totpBusy || !totpForm.reportValidity()) return;
    totpBusy = true;
    totpSubmit.disabled = true;
    totpSubmit.setAttribute("aria-busy", "true");
    totpLabel.textContent = tr("totp.verifying");
    totpError.textContent = "";
    try {
      const response = await fetch("/auth/login/totp", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          code: totpCode.value.trim(),
          remember: pendingRemember,
          next: pendingNext,
        }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true) {
        totpCode.value = "";
        window.location.replace(safeNext(data.next || pendingNext));
        return;
      }
      if (response.status === 429) {
        totpError.textContent = tr("totp.rateLimited");
      } else if (response.status === 401) {
        totpError.textContent = data?.error || tr("totp.invalid");
        totpCode.focus();
        totpCode.select();
      } else {
        totpError.textContent = data?.error || tr("totp.failed");
      }
    } catch {
      totpError.textContent = tr("error.network");
    } finally {
      totpBusy = false;
      totpSubmit.disabled = false;
      totpSubmit.setAttribute("aria-busy", "false");
      totpLabel.textContent = tr("totp.submit");
    }
  });

  forgotLink.addEventListener("click", () => {
    showPanel("forgot");
    forgotError.textContent = "";
    forgotNotice.hidden = true;
    forgotNotice.textContent = "";
    forgotUsername.value = username.value.trim();
    forgotUsername.focus();
  });
  forgotBack.addEventListener("click", () => {
    showPanel("login");
    forgotError.textContent = "";
    forgotNotice.hidden = true;
    username.focus();
  });
  forgotUsername.addEventListener("input", () => {
    forgotError.textContent = "";
  });
  forgotForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (forgotBusy || !forgotForm.reportValidity()) return;
    forgotBusy = true;
    forgotSubmit.disabled = true;
    forgotSubmit.setAttribute("aria-busy", "true");
    forgotLabel.textContent = tr("forgot.sending");
    forgotError.textContent = "";
    forgotNotice.hidden = true;
    try {
      const response = await fetch("/auth/password-reset/request", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ username: forgotUsername.value.trim() }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true) {
        forgotNotice.textContent = data.message || tr("forgot.sent");
        forgotNotice.hidden = false;
        return;
      }
      if (response.status === 429) {
        forgotError.textContent = tr("error.rateLimited");
      } else {
        forgotError.textContent = data?.error || tr("forgot.failed");
      }
    } catch {
      forgotError.textContent = tr("error.network");
    } finally {
      forgotBusy = false;
      forgotSubmit.disabled = false;
      forgotSubmit.setAttribute("aria-busy", "false");
      forgotLabel.textContent = tr("forgot.submit");
    }
  });

  if (new URLSearchParams(window.location.search).get("forgot") === "1") {
    showPanel("forgot");
  }

  // 邀请 / 重置密码链接（CB-040）：/login?invite=cbi_… —— 朋友自己设账号名和密码。
  const inviteToken = new URLSearchParams(window.location.search).get("invite");
  if (inviteToken) {
    setupInvite(inviteToken);
    return;
  }

  // A returning session opens its original workspace without asking for credentials again.
  const sessionController = new AbortController();
  const sessionTimeout = window.setTimeout(
    () => sessionController.abort(),
    8000,
  );
  fetch("/auth/session", {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: sessionController.signal,
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (data?.authenticated === true && !submitting)
        window.location.replace(next);
    })
    .catch(() => {})
    .finally(() => window.clearTimeout(sessionTimeout));

  function setupInvite(token) {
    const heading = document.getElementById("login-heading");
    const label = document.querySelector(".section-label");
    const description = document.querySelector(".login-description");
    const inviteForm = document.getElementById("invite-form");
    const inviteUser = document.getElementById("invite-username");
    const inviteName = document.getElementById("invite-name");
    const invitePassword = document.getElementById("invite-password");
    const inviteConfirm = document.getElementById("invite-confirm");
    const inviteError = document.getElementById("invite-error");
    const inviteSubmit = document.getElementById("invite-submit");
    const inviteLabel = document.getElementById("invite-label");
    let kind = "invite";
    let busy = false;
    form.hidden = true;
    label.textContent = tr("invite.eyebrow");
    heading.textContent = tr("invite.opening");
    description.textContent = "";
    const fail = (message) => {
      heading.textContent = tr("invite.unavailable");
      description.textContent = message;
      inviteForm.hidden = true;
    };
    fetch(`/auth/invite?token=${encodeURIComponent(token)}`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    })
      .then(async (response) => ({
        response,
        data: await response.json().catch(() => null),
      }))
      .then(({ response, data }) => {
        if (!response.ok || data?.ok !== true)
          return fail(data?.error || tr("invite.invalid"));
        kind = data.kind;
        inviteForm.hidden = false;
        if (kind === "reset") {
          label.textContent = tr("invite.resetEyebrow");
          heading.textContent = tr("invite.resetHeading");
          description.textContent = tr("invite.resetDescription", {
            username: data.username || "",
          });
          document.getElementById("invite-username-field").hidden = true;
          document.getElementById("invite-name-field").hidden = true;
          inviteLabel.textContent = tr("invite.saveAndSignIn");
          invitePassword.focus();
        } else {
          heading.textContent = tr("invite.joinHeading");
          description.textContent = tr("invite.joinDescription");
          inviteUser.required = true;
          inviteUser.focus();
        }
      })
      .catch(() => fail(tr("error.network")));
    for (const input of [inviteUser, inviteName, invitePassword, inviteConfirm])
      input.addEventListener("input", () => {
        inviteError.textContent = "";
      });
    inviteForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy || !inviteForm.reportValidity()) return;
      if (invitePassword.value !== inviteConfirm.value) {
        inviteError.textContent = tr("invite.mismatch");
        inviteConfirm.focus();
        return;
      }
      busy = true;
      inviteSubmit.disabled = true;
      inviteSubmit.setAttribute("aria-busy", "true");
      const idle = inviteLabel.textContent;
      inviteLabel.textContent = tr("invite.saving");
      try {
        const response = await fetch("/auth/invite", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            token,
            username: kind === "invite" ? inviteUser.value.trim() : undefined,
            displayName:
              kind === "invite" ? inviteName.value.trim() : undefined,
            password: invitePassword.value,
            remember: true,
          }),
        });
        const data = await response.json().catch(() => null);
        if (response.ok && data?.ok === true && data?.requiresTotp === true) {
          invitePassword.value = "";
          inviteConfirm.value = "";
          pendingRemember = true;
          pendingNext = "/";
          inviteForm.hidden = true;
          showPanel("totp");
          totpCode.value = "";
          totpError.textContent = "";
          totpCode.focus();
          return;
        }
        if (response.ok && data?.ok === true) {
          invitePassword.value = "";
          inviteConfirm.value = "";
          window.location.replace("/");
          return;
        }
        inviteError.textContent =
          data?.error ||
          (response.status === 429
            ? tr("error.rateLimited")
            : tr("invite.saveFailed"));
      } catch {
        inviteError.textContent = tr("error.network");
      } finally {
        busy = false;
        inviteSubmit.disabled = false;
        inviteSubmit.setAttribute("aria-busy", "false");
        inviteLabel.textContent = idle;
      }
    });
  }
})();
