(() => {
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
      sectionLabel.textContent = "欢迎回来";
      heading.textContent = "登录工作空间";
      description.textContent = "使用你的账号继续。";
    } else if (panel === "totp") {
      sectionLabel.textContent = "两步验证";
      heading.textContent = "输入验证码";
      description.textContent =
        "请输入身份验证器中的 6 位验证码，或使用一次性备份码。";
    } else {
      sectionLabel.textContent = "找回密码";
      heading.textContent = "重置密码";
      description.textContent =
        "输入账号名，我们会把一次性重置链接发送到绑定邮箱。";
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
    submitLabel.textContent = busy ? "正在登录" : "登录";
  }

  toggle.addEventListener("click", () => {
    const visible = password.type === "password";
    password.type = visible ? "text" : "password";
    toggle.textContent = visible ? "隐藏" : "显示";
    toggle.setAttribute("aria-label", visible ? "隐藏密码" : "显示密码");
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
        setError("账号或密码不正确，请重新输入。", true);
        password.focus();
        password.select();
      } else if (response.status === 429) {
        setError("登录尝试次数较多，请稍后再试。");
      } else if (response.status === 403) {
        setError("登录请求已失效，请刷新页面后重试。");
      } else {
        setError("暂时无法登录，请稍后重试。");
      }
    } catch (cause) {
      setError(
        cause?.name === "AbortError"
          ? "连接超时，请重试。"
          : "无法连接，请检查网络后重试。",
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
    totpLabel.textContent = "正在验证";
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
        totpError.textContent = "尝试次数较多，请稍后再试。";
      } else if (response.status === 401) {
        totpError.textContent =
          data?.error || "验证码或备份码不正确，请重试。";
        totpCode.focus();
        totpCode.select();
      } else {
        totpError.textContent = data?.error || "暂时无法验证，请稍后重试。";
      }
    } catch {
      totpError.textContent = "无法连接，请检查网络后重试。";
    } finally {
      totpBusy = false;
      totpSubmit.disabled = false;
      totpSubmit.setAttribute("aria-busy", "false");
      totpLabel.textContent = "验证并登录";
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
    forgotLabel.textContent = "正在发送";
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
        forgotNotice.textContent =
          data.message || "如果账号存在且绑定了邮箱，重置链接已发送。";
        forgotNotice.hidden = false;
        return;
      }
      if (response.status === 429) {
        forgotError.textContent = "尝试次数较多，请稍后再试。";
      } else {
        forgotError.textContent =
          data?.error || "暂时无法发送重置链接，请稍后重试。";
      }
    } catch {
      forgotError.textContent = "无法连接，请检查网络后重试。";
    } finally {
      forgotBusy = false;
      forgotSubmit.disabled = false;
      forgotSubmit.setAttribute("aria-busy", "false");
      forgotLabel.textContent = "发送重置链接";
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
    label.textContent = "邀请";
    heading.textContent = "正在打开邀请…";
    description.textContent = "";
    const fail = (message) => {
      heading.textContent = "链接不可用";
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
          return fail(
            data?.error || "邀请链接无效或已过期，请向管理员要一个新的。",
          );
        kind = data.kind;
        inviteForm.hidden = false;
        if (kind === "reset") {
          label.textContent = "重置密码";
          heading.textContent = "设置新密码";
          description.textContent =
            "账号：" +
            (data.username || "") +
            "。设好后旧密码和已登录的设备都会失效。";
          document.getElementById("invite-username-field").hidden = true;
          document.getElementById("invite-name-field").hidden = true;
          inviteLabel.textContent = "保存并登录";
          invitePassword.focus();
        } else {
          heading.textContent = "加入 ChisaBot";
          description.textContent =
            "设一个账号名和密码，以后用它登录网页、PC 和手机客户端。";
          inviteUser.required = true;
          inviteUser.focus();
        }
      })
      .catch(() => fail("无法连接，请检查网络后重试。"));
    for (const input of [inviteUser, inviteName, invitePassword, inviteConfirm])
      input.addEventListener("input", () => {
        inviteError.textContent = "";
      });
    inviteForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy || !inviteForm.reportValidity()) return;
      if (invitePassword.value !== inviteConfirm.value) {
        inviteError.textContent = "两次输入的密码不一样。";
        inviteConfirm.focus();
        return;
      }
      busy = true;
      inviteSubmit.disabled = true;
      inviteSubmit.setAttribute("aria-busy", "true");
      const idle = inviteLabel.textContent;
      inviteLabel.textContent = "正在保存";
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
            ? "尝试次数较多，请稍后再试。"
            : "暂时无法保存，请稍后重试。");
      } catch {
        inviteError.textContent = "无法连接，请检查网络后重试。";
      } finally {
        busy = false;
        inviteSubmit.disabled = false;
        inviteSubmit.setAttribute("aria-busy", "false");
        inviteLabel.textContent = idle;
      }
    });
  }
})();
