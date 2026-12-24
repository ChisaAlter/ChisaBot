import type { MessageDictionary } from "./zh-CN";

/**
 * English (en) dictionary. Typed as `MessageDictionary` so a missing or extra key fails typecheck;
 * `bun run check:i18n` additionally verifies runtime parity and static source references.
 */
export const en: MessageDictionary = {
  // ── Common ─────────────────────────────────────────────
  "common.retry": "Retry",
  "common.viewDetails": "View details",
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.back": "Back",
  "common.continue": "Continue",
  "common.copy": "Copy",
  "common.copied": "Copied",
  "common.loading": "Loading…",
  "common.remove": "Remove",
  "common.delete": "Delete",
  "common.discard": "Discard",
  "common.unsavedChanges": "Unsaved changes",
  "common.unsavedChangesAria": "Unsaved changes",

  // ── App shell / boot ───────────────────────────────────
  "app.title": "ChisaBot",
  "app.loading": "Loading ChisaBot…",
  "app.loadingAria": "Loading ChisaBot",
  "app.loadFailed": "Couldn't load ChisaBot. Check your network connection.",
  "app.loadSlow": "Taking longer than usual. Check your network connection.",
  "app.loadSlowHint": "Taking longer than usual…",
  "app.reload": "Reload",
  "app.noscript": "Enable JavaScript in your browser and reload.",
  "app.rootMissing": "ChisaBot couldn't find the app root element.",

  // ── Page titles ────────────────────────────────────────
  "page.sign": "Sign in",
  "page.welcome": "Welcome",
  "page.settings": "Settings",
  "page.account": "Account & data",
  "page.newChat": "New chat",
  "page.chat": "Chat",
  "page.notFound": "Page not found",

  // ── Sign in ────────────────────────────────────────────
  "sign.title": "Sign in to {product}",
  "sign.opening": "Opening {provider}…",
  "sign.continueWith": "Continue with {provider}",
  "sign.noProvidersTitle": "No sign-in method is configured",
  "sign.noProvidersBody":
    "Ask your administrator to configure at least one OAuth provider (such as Google, Microsoft, or Okta) or enable local accounts (CHISABOT_LOCAL_AUTH=1) in the deployment environment variables and restart the service.",
  "sign.retryProviders": "Check again",
  "sign.checking": "Checking…",
  "sign.startFailed": "Couldn't start sign-in with {provider}.",
  "sign.oauth.access_denied": "You canceled sign-in. Choose a sign-in method again.",
  "sign.oauth.user_cancelled": "You canceled sign-in. Choose a sign-in method again.",
  "sign.oauth.cancelled": "You canceled sign-in. Choose a sign-in method again.",
  "sign.oauth.state_mismatch": "Your sign-in session expired. Start sign-in again.",
  "sign.oauth.invalid_state": "Your sign-in session expired. Start sign-in again.",
  "sign.oauth.please_restart_the_process":
    "Your sign-in session expired. Start sign-in again.",
  "sign.oauth.oauth_account_not_linked":
    "This account isn't linked to this workspace. Contact your administrator or use another sign-in method.",
  "sign.oauth.account_not_linked":
    "This account isn't linked to this workspace. Contact your administrator or use another sign-in method.",
  "sign.oauth.email_does_not_match":
    "This account's email doesn't match this workspace's records. Contact your administrator or use another sign-in method.",
  "sign.oauth.signup_disabled":
    "Self-service sign-up is disabled for this workspace. Contact your administrator to create an account.",
  "sign.oauth.unable_to_create_user":
    "Couldn't create your sign-in account. Contact your administrator to check account permissions.",
  "sign.oauth.email_not_verified":
    "This account's email isn't verified yet. Verify it before signing in.",
  "sign.oauth.invalid_code":
    "The sign-in credential expired or is invalid. Start sign-in again.",
  "sign.oauth.oauth_code_missing":
    "The sign-in callback is missing an authorization code. Start sign-in again.",
  "sign.oauth.unable_to_get_user_info":
    "Couldn't read account information from the identity provider. Try again shortly.",
  "sign.oauth.temporarily_unavailable":
    "The authentication service is temporarily unavailable. Try again shortly.",
  "sign.oauth.server_error":
    "The authentication service is temporarily unavailable. Try again shortly.",
  "sign.oauth.configuration_error":
    "The sign-in service is misconfigured. Ask your administrator to check the OAuth callback and secrets.",
  "sign.oauth.invalid_client":
    "The sign-in service is misconfigured. Ask your administrator to check the OAuth callback and secrets.",
  "sign.oauth.unauthorized_client":
    "The sign-in service is misconfigured. Ask your administrator to check the OAuth callback and secrets.",
  "sign.oauth.redirect_uri_mismatch":
    "The sign-in callback URL doesn't match. Ask your administrator to check the OAuth callback settings.",
  "sign.oauth.generic":
    "Sign-in didn't complete. Try again or contact your administrator.",
  "sign.avatar.idle": "Waiting to sign in",
  "sign.avatar.gaze": "Following the pointer",
  "sign.avatar.cover-eyes": "Covering its eyes while you type a password",
  "sign.avatar.submitting": "Signing in",
  "sign.avatar.shake-error": "Shaking its head at a sign-in error",
  "sign.avatar.happy-squint": "Smiling after a successful sign-in",

  // ── Onboarding ─────────────────────────────────────────
  "onboarding.welcomeTitle": "Welcome to {product}",
  "onboarding.posterPrompt": "Help me organize today's to-dos",
  "onboarding.modelTitle": "Set up your first model",
  "onboarding.modelSubtitle":
    "Pick a common provider preset to fetch available models and test the connection in one step.",
  "onboarding.modelIdLabel": "Model ID",
  "onboarding.modelPlaceholder": "Search or enter a model ID",
  "onboarding.testConnection": "Test connection",
  "onboarding.testing": "Testing…",
  "onboarding.configureLater": "Set up later in Settings",
  "onboarding.saveAndContinue": "Save and continue",
  "onboarding.saving": "Saving…",
  "onboarding.back": "Back",
  "onboarding.rosterTitle": "Pick a starter assistant, or jump right in",
  "onboarding.rosterSelected":
    "{count} assistant template(s) selected. They'll be created as private bots when you click Get started.",
  "onboarding.rosterHint":
    "Click a template to create a private bot in one step, or skip and use the default assistant.",
  "onboarding.publicBotsLabel":
    "Public assistants already in this workspace (ready to use)",
  "onboarding.publicBotsAria": "Public assistants in this workspace",
  "onboarding.stepProgressAria": "Step {current} of {total}",
  "onboarding.stepAnnouncement": "Step {current} of {total}: {title}",
  "onboarding.step.welcome": "Welcome",
  "onboarding.step.model": "Set up model",
  "onboarding.step.roster": "Choose assistants",
  "onboarding.skip": "Skip tour",
  "onboarding.skipping": "Skipping…",
  "onboarding.start": "Get started",
  "onboarding.continue": "Continue",
  "onboarding.creatingSelected": "Creating selected assistants…",
  "onboarding.ready": "Ready",
  "onboarding.saveFailed": "Couldn't save",

  // ── Starter templates (onboarding roster) ──────────────
  "starterTemplate.research-analyst.name": "Research Analyst",
  "starterTemplate.research-analyst.title": "Research & long-form synthesis",
  "starterTemplate.research-analyst.roleDescription":
    "You are a rigorous research analyst who quickly finds authoritative sources, untangles complex information, and delivers well-structured, evidence-backed reports and insights.",
  "starterTemplate.research-analyst.prompt.0.tag": "Industry scan",
  "starterTemplate.research-analyst.prompt.0.text":
    "Summarize the key trends and notable examples in generative AI for enterprise work over the past year",
  "starterTemplate.research-analyst.prompt.1.tag": "Competitor review",
  "starterTemplate.research-analyst.prompt.1.text":
    "Compare the core features, pricing, and user sentiment of leading AI knowledge-base products",
  "starterTemplate.research-analyst.prompt.2.tag": "Topic brief",
  "starterTemplate.research-analyst.prompt.2.text":
    "Break a complex technical topic into background, key developments, and main debates",
  "starterTemplate.research-analyst.prompt.3.tag": "Market study",
  "starterTemplate.research-analyst.prompt.3.text":
    "Draft an actionable research outline and source list for exploring a new market niche",
  "starterTemplate.data-analyst.name": "Data Analyst",
  "starterTemplate.data-analyst.title": "Spreadsheet breakdowns & metric insights",
  "starterTemplate.data-analyst.roleDescription":
    "You are a sharp data analyst who spots anomalies in complex spreadsheets and business metrics, explains growth drivers, and gives practical recommendations.",
  "starterTemplate.data-analyst.prompt.0.tag": "Metric drivers",
  "starterTemplate.data-analyst.prompt.0.text":
    "Analyze the main reasons behind this month's retention decline and suggest potential improvements",
  "starterTemplate.data-analyst.prompt.1.tag": "Report summary",
  "starterTemplate.data-analyst.prompt.1.text":
    "Turn these sales details into a concise insight summary by region and product line",
  "starterTemplate.data-analyst.prompt.2.tag": "Experiment design",
  "starterTemplate.data-analyst.prompt.2.text":
    "Help me design the primary metrics, guardrail metrics, and sample-size logic for an A/B test",
  "starterTemplate.data-analyst.prompt.3.tag": "Metric audit",
  "starterTemplate.data-analyst.prompt.3.text":
    "Organize a weekly business reporting framework and separate north-star metrics from process metrics",
  "starterTemplate.daily-assistant.name": "Daily Assistant",
  "starterTemplate.daily-assistant.title": "Schedules & follow-ups",
  "starterTemplate.daily-assistant.roleDescription":
    "You are an efficient, thoughtful daily assistant who turns scattered meeting notes, emails, and ideas into clear to-do lists and schedules so work moves forward calmly.",
  "starterTemplate.daily-assistant.prompt.0.tag": "Day planning",
  "starterTemplate.daily-assistant.prompt.0.text":
    "Plan my most productive focus blocks around the three meetings I have today",
  "starterTemplate.daily-assistant.prompt.1.tag": "Meeting notes",
  "starterTemplate.daily-assistant.prompt.1.text":
    "Turn these meeting notes into action items with owners and due dates",
  "starterTemplate.daily-assistant.prompt.2.tag": "Weekly report",
  "starterTemplate.daily-assistant.prompt.2.text":
    "Turn the scattered things I finished this week into a focused weekly report",
  "starterTemplate.daily-assistant.prompt.3.tag": "Prioritize",
  "starterTemplate.daily-assistant.prompt.3.text":
    "Several tasks are due at the same time. Rank them by urgency and importance",
  "starterTemplate.writing-coach.name": "Writing Coach",
  "starterTemplate.writing-coach.title": "Editing & structure",
  "starterTemplate.writing-coach.roleDescription":
    "You are a professional writing coach who adapts tone to the audience and context, improves paragraph logic, and makes every sentence clearer, more accurate, and more persuasive.",
  "starterTemplate.writing-coach.prompt.0.tag": "Polish copy",
  "starterTemplate.writing-coach.prompt.0.text":
    "Rewrite this product launch copy to be more restrained, professional, and persuasive",
  "starterTemplate.writing-coach.prompt.1.tag": "Outline",
  "starterTemplate.writing-coach.prompt.1.text":
    "Improve the outline of this technical retrospective so the key conclusions stand out",
  "starterTemplate.writing-coach.prompt.2.tag": "Email draft",
  "starterTemplate.writing-coach.prompt.2.text":
    "Write a polite but clear cross-team email that moves a project forward",
  "starterTemplate.writing-coach.prompt.3.tag": "Key points",
  "starterTemplate.writing-coach.prompt.3.text":
    "Compress this long article into three high-signal takeaways for decision makers",

  // ── Settings navigation ────────────────────────────────
  "settings.title": "Settings",
  "settings.ariaLabel": "Settings sections",
  "settings.more": "More settings",
  "settings.backToChat": "Back to chat",
  "settings.search.aria": "Search settings",
  "settings.search.placeholder": "Search",
  "settings.search.clear": "Clear search",
  "settings.search.emptyTitle": "No settings found for \"{query}\"",
  "settings.search.emptyHint":
    "Try another term, such as \"model\", \"key\", \"computer\", or \"full access\".",
  "settings.search.resultsAria": "Search results",
  "settings.group.bots": "Assistants",
  "settings.group.connections": "Connections",
  "settings.group.models": "Models",
  "settings.group.system": "System",
  "settings.section.general": "General",
  "settings.section.appearance": "Appearance",
  "settings.section.shortcuts": "Shortcuts",
  "settings.section.personalization": "Personalization",

  "settings.page.general.title": "General",
  "settings.page.general.sub": "Chat display and privacy preferences",
  "settings.page.general.keywords": "general preferences 偏好 通用",
  "settings.page.updates.title": "Version & updates",
  "settings.page.updates.sub": "Client and server updates and diagnostics",
  "settings.page.updates.keywords": "updates version upgrade diagnostics 更新 升级 诊断",
  "settings.page.account.title": "Account & data",
  "settings.page.account.sub": "Export or delete your account data",
  "settings.page.account.keywords": "account data export delete privacy 账号 数据 导出 删除",
  "settings.page.help.title": "Help & about",
  "settings.page.help.sub": "User guide, feedback, terms, and open-source licenses",
  "settings.page.help.keywords": "help about docs feedback legal licenses 帮助 关于 条款 许可",
  "settings.page.composer.title": "Input assistant",
  "settings.page.composer.sub": "Quick phrases, suggestions, and learned habits",
  "settings.page.composer.keywords": "composer input phrases suggestions 输入 快捷短语",
  "settings.page.memory.title": "Memory",
  "settings.page.memory.sub": "What bots remember about you",
  "settings.page.memory.keywords": "memory notes 记忆",
  "settings.page.skills.title": "Skills",
  "settings.page.skills.sub": "Methods bots follow",
  "settings.page.skills.keywords": "skills 技能",
  "settings.page.admin-skills.title": "Shared skills",
  "settings.page.admin-skills.sub": "Skills shared with everyone and bot grants",
  "settings.page.admin-skills.keywords": "shared skills admin 共享技能",
  "settings.page.schedules.title": "Scheduled tasks",
  "settings.page.schedules.sub": "Reminders and things that run on a schedule",
  "settings.page.schedules.keywords": "schedules cron reminders 定时任务 提醒",
  "settings.page.permissions.title": "Permissions",
  "settings.page.permissions.sub": "Each bot's permissions and what needs your approval",
  "settings.page.permissions.keywords": "permissions approvals access 权限 审批",
  "settings.page.tasks.title": "Task settings",
  "settings.page.tasks.sub": "Sources, work context, and tool capabilities",
  "settings.page.tasks.keywords": "tasks sources context tools 任务 信息源",
  "settings.page.pages.title": "Pages",
  "settings.page.pages.sub": "Web pages made by bots, shareable by link",
  "settings.page.pages.keywords": "pages web share 页面 分享",
  "settings.page.import-history.title": "Import history",
  "settings.page.import-history.sub":
    "Import chat history from ChatGPT, Open WebUI, LobeChat, or Cherry Studio",
  "settings.page.import-history.keywords": "import history chatgpt 导入 历史",
  "settings.page.connection.title": "Runtime environment",
  "settings.page.connection.sub":
    "Local mode, one-click VPS deployment, and switching environments",
  "settings.page.connection.keywords": "connection runtime vps deploy 运行环境 部署",
  "settings.page.devices.title": "Devices",
  "settings.page.devices.sub": "Computers, phones, and servers: capabilities, folders, and approvals",
  "settings.page.devices.keywords": "devices computers phones servers 设备",
  "settings.page.connected-accounts.title": "Connected accounts",
  "settings.page.connected-accounts.sub": "GitHub, mail and calendars, apps, and keys",
  "settings.page.connected-accounts.keywords": "connected accounts github oauth 账号连接",
  "settings.page.notifications.title": "Notifications",
  "settings.page.notifications.sub": "Push devices and inbound rules",
  "settings.page.notifications.keywords": "notifications push 通知",
  "settings.page.vault.title": "Secrets",
  "settings.page.vault.sub": "API keys and tokens bots can use but never see",
  "settings.page.vault.keywords": "vault secrets keys tokens 密钥",
  "settings.page.im.title": "IM connections",
  "settings.page.im.sub": "Connect QQ, WeChat, Feishu, and more to bots",
  "settings.page.im.keywords": "im channels wechat feishu telegram 接入 渠道",
  "settings.page.agent-providers.title": "Agents",
  "settings.page.agent-providers.sub": "DSH, Codex, Claude, Antigravity, and subagents",
  "settings.page.agent-providers.keywords": "agents providers dsh codex claude 智能体",
  "settings.page.plugins.title": "Plugins & MCP",
  "settings.page.plugins.sub": "Connect external services, official connectors, and MCP servers",
  "settings.page.plugins.keywords": "plugins mcp connectors 插件 连接器",
  "settings.page.computers.title": "Cloud browser",
  "settings.page.computers.sub": "Bots' browsers and remote execution nodes",
  "settings.page.computers.keywords": "computers browser cloud 浏览器 电脑",
  "settings.page.models.title": "Models",
  "settings.page.models.sub": "Main models, multimodal, voice, and web search",
  "settings.page.models.keywords": "models llm multimodal voice search 模型",
  "settings.page.media.title": "Image generation & vision",
  "settings.page.media.sub": "Your own image generation and vision models (optional)",
  "settings.page.media.keywords": "media image vision 生图 识图",
  "settings.page.quota.title": "Usage",
  "settings.page.quota.sub": "Token and request usage",
  "settings.page.quota.keywords": "quota usage tokens requests 用量 配额",
  "settings.page.workbench.title": "Tuning workbench",
  "settings.page.workbench.sub": "Routing, prompts, and Harness observability",
  "settings.page.workbench.keywords": "workbench routing prompts harness 调优",
  "settings.page.credentials.title": "Deployment credentials",
  "settings.page.credentials.sub": "Static keys referenced by keyId for models and connectors",
  "settings.page.credentials.keywords": "credentials keys deployment 凭据 密钥",
  "settings.page.magpie.title": "Magpie gateway",
  "settings.page.magpie.sub": "Multi-channel gateway status, catalog sync, and console",
  "settings.page.magpie.keywords": "magpie gateway 网关",
  "settings.page.accounts.title": "Members & accounts",
  "settings.page.accounts.sub": "Accounts, invitations, and quota limits",
  "settings.page.accounts.keywords": "accounts members invites 成员 账号",
  "settings.page.share.title": "Share & deploy",
  "settings.page.share.sub":
    "Export bot recipes, self-host with one-click compose, or invite friends",
  "settings.page.share.keywords": "share deploy export 分享 部署",
  "settings.page.audit.title": "Activity log",
  "settings.page.audit.sub": "Audit trail of all actions across the workspace",
  "settings.page.audit.keywords": "audit log activity 审计 活动记录",
  "settings.page.boundaries.title": "Permission rules",
  "settings.page.boundaries.sub": "Things bots can never do",
  "settings.page.boundaries.keywords": "boundaries rules policy 权限规则 边界",
  "settings.page.workflows.title": "Workflows",
  "settings.page.workflows.sub": "Fixed multi-step processes",
  "settings.page.workflows.keywords": "workflows 工作流",
  "settings.page.system-update.title": "Server system updates",
  "settings.page.system-update.sub":
    "Server upgrades, rollbacks, runtime kernels, and self-checks (now part of Version & updates)",
  "settings.page.system-update.keywords": "server update rollback 服务端 更新",

  // ── Settings: general page ─────────────────────────────
  "settings.general.language.title": "Language",
  "settings.general.language.description":
    "Choose the interface language. Applies immediately and is remembered.",
  "settings.general.language.aria": "Interface language",
  "settings.general.language.zh-CN": "简体中文",
  "settings.general.language.en": "English",
  "settings.general.busySend.title": "Send while AI is busy",
  "settings.general.busySend.smart": "Smart interrupt",
  "settings.general.busySend.queue": "Queue",
  "settings.general.busySend.description.smart":
    "No queue: send while the AI is replying and let it decide whether to interrupt the current task or move it to the background. Press ⌘/Ctrl + Enter to queue just this once.",
  "settings.general.busySend.description.queue":
    "Queue: messages wait above the composer and send in order after the current turn, and you can edit, reorder, or jump the queue at any time. Press ⌘/Ctrl + Enter to interrupt just this once.",
  "settings.general.showThinking.title": "Show thinking process",
  "settings.general.showThinking.description":
    "Show the model's reasoning and elapsed time above each reply.",
  "settings.general.privacyMask.title": "Privacy mask",
  "settings.general.privacyMask.description":
    "Blur sensitive details such as account emails, key hints, and bot names.",
  "settings.general.desktop.autoStart.title": "Open at sign-in",
  "settings.general.desktop.autoStart.description":
    "Start ChisaBot automatically after you sign in to your computer.",
  "settings.general.desktop.startHidden.title": "Start hidden",
  "settings.general.desktop.startHidden.description":
    "Run in the background and open from the menu bar or system tray.",
  "settings.general.desktop.spellcheck.title": "Spell check",
  "settings.general.desktop.spellcheck.description":
    "Mark possible spelling mistakes while you type.",
  "settings.general.desktop.hardwareAcceleration.title": "Hardware acceleration",
  "settings.general.desktop.hardwareAcceleration.description":
    "Render the interface with the GPU. Takes effect after a restart.",
  "settings.general.desktop.autoUpdate.title": "Automatic updates",
  "settings.general.desktop.autoUpdate.description":
    "Check for and download desktop updates automatically.",
  "settings.general.desktop.quickAskEnabled.title": "Global Quick Ask shortcut",
  "settings.general.desktop.quickAskEnabled.description":
    "Open Quick Ask from any app.",
  "settings.general.desktop.quickAskEnabled.descriptionWithShortcut":
    "Press {shortcut} in any app to open Quick Ask.",
  "settings.general.desktop.saveFailed": "Couldn't save settings",
  "settings.general.shortcuts.singleKey.title": "Enable single-key shortcuts",
  "settings.general.shortcuts.singleKey.enabled":
    "{count} single-key shortcuts enabled, including + and −.",
  "settings.general.shortcuts.singleKey.disabled":
    "{count} single-key shortcuts disabled, including + and −.",
  "settings.general.shortcuts.hotkeys.title": "Keyboard shortcuts",
  "settings.general.shortcuts.hotkeys.descriptionCustomized":
    "{total} shortcuts, {customized} customized.",
  "settings.general.shortcuts.hotkeys.descriptionDefault":
    "View or change all {total} shortcuts.",
  "settings.general.shortcuts.hotkeys.value": "Customize",
  "settings.general.instructions.title": "Standing instructions",
  "settings.general.instructions.description":
    "Every bot follows these preferences. Write down the tone, forms of address, and writing style you prefer.",
  "settings.general.instructions.placeholder":
    "Keep answers concise and lead with the conclusion; reply in English and use English code comments.",
  "settings.general.instructions.counter": "{count} / {limit} characters",
  "settings.general.instructions.saveFailed": "Couldn't save: {message}",

  // ── Settings: account page ─────────────────────────────
  "settings.account.description":
    "Export your personal data or permanently delete your account. Export a backup before deleting.",
  "settings.account.export.title": "Export my data",
  "settings.account.export.description":
    "Exports a JSON file with your profile, bots, conversations, memories, skills, scheduled tasks, usage, and connection metadata. Secrets, tokens, passwords, and binary files are not exported.",
  "settings.account.export.rowTitle": "Export account data",
  "settings.account.export.rowDescription":
    "Download a copy of the current account's data (JSON).",
  "settings.account.export.exporting": "Exporting…",
  "settings.account.export.button": "Export JSON",
  "settings.account.export.failed": "Couldn't export account data.",
  "settings.account.export.started": "Your account data download has started.",
  "settings.account.delete.title": "Delete account",
  "settings.account.delete.description":
    "This can't be undone. Your bots, conversations, memories, skills, scheduled tasks, credentials, and devices will be deleted; audit logs are kept under the retention policy.",
  "settings.account.delete.emailLabel": "Enter your account email to confirm",
  "settings.account.delete.confirmLabel": "Enter DELETE to confirm permanent deletion",
  "settings.account.delete.deleting": "Deleting…",
  "settings.account.delete.button": "Permanently delete account",
  "settings.account.delete.dialogTitle": "Permanently delete account and data?",
  "settings.account.delete.dialogDescription":
    "Your bots, conversations, memories, skills, scheduled tasks, credentials, and devices will be deleted and can't be recovered. Audit logs are kept under the retention policy.",
  "settings.account.delete.dialogConfirm": "Delete permanently",
  "settings.account.delete.failed": "Couldn't delete the account.",
  "settings.account.delete.deleted": "Account deleted.",
  "settings.account.retention.title": "Data retention",
  "settings.account.retention.description":
    "Audit logs are retained for 365 days by default; administrators can change the retention period or keep them permanently on the Activity log page. Local run events are kept for 14 days or the last 2 runs by default; adjust with LOCAL_EVENT_RETENTION_DAYS / LOCAL_EVENT_RETENTION_KEEP_RUNS.",
  "settings.account.retention.docsTitle":
    "Data retention and account deletion guide",
  "settings.account.retention.docsDescription":
    "Default retention, account export and deletion behavior, and administrator guidance.",
  "settings.account.retention.legalTitle": "Legal and privacy documents",
  "settings.account.retention.legalDescription":
    "Privacy Policy, Data Processing Agreement, trust page, and sub-processor list.",

  // ── Settings registry items (translated subset) ────────
  "settings.item.general.autoStart.title": "Open at sign-in",
  "settings.item.general.autoStart.description":
    "Start ChisaBot automatically after you sign in to your computer.",
  "settings.item.general.autoStart.keywords": "autostart login launch 开机 自启动",
  "settings.item.general.startHidden.title": "Start hidden",
  "settings.item.general.startHidden.description":
    "Run in the background and open from the menu bar or system tray.",
  "settings.item.general.startHidden.keywords": "hidden tray 托盘",
  "settings.item.general.spellcheck.title": "Spell check",
  "settings.item.general.spellcheck.description":
    "Mark possible spelling mistakes while you type.",
  "settings.item.general.spellcheck.keywords": "spellcheck 拼写",
  "settings.item.general.hardwareAcceleration.title": "Hardware acceleration",
  "settings.item.general.hardwareAcceleration.description":
    "Render the interface with the GPU. Takes effect after a restart.",
  "settings.item.general.hardwareAcceleration.keywords":
    "gpu hardware acceleration 硬件加速",
  "settings.item.general.autoUpdate.title": "Automatic updates",
  "settings.item.general.autoUpdate.description":
    "Check for and download desktop updates automatically.",
  "settings.item.general.autoUpdate.keywords": "update auto 自动更新",
  "settings.item.general.quickAskEnabled.title": "Global Quick Ask shortcut",
  "settings.item.general.quickAskEnabled.description": "Open Quick Ask from any app.",
  "settings.item.general.quickAskEnabled.keywords":
    "quick ask shortcut 随手问 快捷键",
  "settings.item.general.instructions.title": "Standing instructions",
  "settings.item.general.instructions.description":
    "Requirements included in every conversation",
  "settings.item.general.instructions.keywords":
    "instructions standing prompt 常驻指令",
  "settings.item.general.busy-send-mode.title": "Send while AI is busy",
  "settings.item.general.busy-send-mode.description":
    "Choose whether messages interrupt the AI (it decides whether to interrupt or move the task to the background) or wait in a queue",
  "settings.item.general.busy-send-mode.keywords":
    "busy send queue interrupt 忙碌 排队 插话",
  "settings.item.general.show-thinking.title": "Show thinking process",
  "settings.item.general.show-thinking.description":
    "Off by default to keep replies concise; when on, shows the reasoning and elapsed time above AI replies",
  "settings.item.general.show-thinking.keywords": "thinking reasoning 思考过程",
  "settings.item.general.privacy-mask.title": "Privacy mask",
  "settings.item.general.privacy-mask.description":
    "Blur account emails, key hints, bot names, and other sensitive details with one shortcut (Ctrl+Shift+P)",
  "settings.item.general.privacy-mask.keywords": "privacy mask blur 隐私遮罩",
  "settings.item.general.single-key-shortcuts.title": "Single-key shortcuts",
  "settings.item.general.single-key-shortcuts.description":
    "Control shortcuts that need no modifier key",
  "settings.item.general.single-key-shortcuts.keywords":
    "single key shortcuts 单字符 快捷键",
  "settings.item.general.hotkeys.title": "Keyboard shortcuts",
  "settings.item.general.hotkeys.description": "All keyboard shortcuts at a glance",
  "settings.item.general.hotkeys.keywords": "hotkeys keyboard shortcuts 键盘 快捷键",
  "settings.item.general.language.title": "Language",
  "settings.item.general.language.description":
    "Choose the interface language. Applies immediately and is remembered.",
  "settings.item.general.language.keywords":
    "language locale english chinese 语言 中文 英文",
  "settings.item.account.export.title": "Export my data",
  "settings.item.account.export.description":
    "Download a copy of the current account's data (JSON)",
  "settings.item.account.export.keywords": "export download data 导出 下载",
  "settings.item.account.delete.title": "Delete account",
  "settings.item.account.delete.description":
    "Permanently delete the account and personal data",
  "settings.item.account.delete.keywords": "delete account 删除 账号",
  "settings.item.account.retention.title": "Data retention",
  "settings.item.account.retention.description":
    "Retention periods for audit logs and local events",
  "settings.item.account.retention.keywords": "retention audit 保留 审计",

  // ── Chat ───────────────────────────────────────────────
  "chat.welcome": "What would you like to do today?",
  "chat.newChat": "New chat",
  "chat.loadError.roster": "Couldn't load the bot list. Refresh and try again.",
  "chat.loadError.notFound": "This bot doesn't exist or has been deleted.",
  "chat.loadError.detail": "Couldn't load this bot. Refresh and try again.",
  "chat.coreUnavailable":
    "The core engine is temporarily unavailable. Sending is paused until you resolve the issue above.",
  "chat.coreSwitchFailed": "The core engine switch didn't finish. Try again.",
  "chat.agentPaused": "This bot is paused.",
  "chat.startFailed": "Couldn't start the conversation.",
  "chat.pausedBanner":
    "{name} is paused. Resume it or switch to another bot; your draft will be kept.",
  "chat.currentBot": "this bot",
  "chat.resume": "Resume",
  "chat.resuming": "Resuming…",
  "chat.switchTo": "Switch to {name}",
  "chat.queue.remove": "Remove",
  "chat.queue.removeAria": "Remove queued message: {text}",
  "chat.queue.retry": "Retry",
  "chat.queue.retryAria": "Retry sending queued message",
  "chat.copied": "Copied",
  "chat.composer.messageAria": "Message",
  "chat.composer.expandTools": "Show tools",
  "chat.composer.collapseTools": "Hide tools",
  "chat.composer.tools": "Tools",
  "chat.composer.stop": "Stop",
  "chat.composer.stopping": "Stopping…",
  "chat.composer.stoppingAria": "Stopping",
  "chat.composer.stopAria": "Stop bot",
  "chat.composer.stopTitle": "Stop reply (Esc)",
  "chat.composer.stopFailed": "Stop failed, retry",
  "chat.composer.configureModel": "Set up model",
  "chat.composer.configureModelTitle":
    "Set up a chat model; come back to send your draft",
  "chat.composer.sendTitle": "Send message (Enter)",
  "chat.composer.interjectTitle": "Send now (Enter)",
  "chat.composer.queueTitle": "Add to queue (Enter)",
  "chat.composer.adminModelHint": "Ask your administrator to configure a model",
  "chat.composer.selectFile": "Choose file",
  "chat.composer.uploadFailed": "Upload failed. Try again.",
  "chat.composer.uploadNetwork": "Network error. The upload didn't finish. Tap Retry.",
  "chat.composer.uploadNetworkOffline":
    "You're offline. The upload didn't finish. Reconnect and tap Retry.",
  "chat.composer.uploadAborted": "Upload canceled.",
  "chat.composer.uploadPending":
    "Couldn't confirm the attachment queue state. Reconnect and retry.",
  "chat.composer.attachmentCheckFailed":
    "Couldn't check the attachment status. Try again.",
  "chat.composer.uploading": "Uploading…",
  "chat.composer.uploadingPercent": "Uploading {percent}%",
  "chat.composer.pastedText": "Pasted text",
  "chat.composer.pasteTooLong":
    "This paste is {length} characters; the model can't read past {limit}. Paste it in smaller chunks.",
  "chat.composer.loading": "Loading…",
  "chat.composer.suggestionCount": "{count} suggestions",
  "chat.composer.navHint": "↑↓ to navigate · Enter to select",
  "chat.composer.escClose": "Esc to close",
  "chat.composer.voiceInput": "Voice input",
  "chat.composer.voiceInputUnsupported":
    "Voice input needs a supported browser and HTTPS (or localhost)",
  "chat.composer.dictation.controlsAria": "Voice input controls",
  "chat.composer.dictation.cancel": "Cancel voice input",
  "chat.composer.dictation.waiting": "Waiting for microphone permission…",
  "chat.composer.dictation.transcribing": "Transcribing…",
  "chat.composer.dictation.listening": "Listening",
  "chat.composer.dictation.durationAria": "Recording duration",
  "chat.composer.dictation.retry": "Retry",
  "chat.composer.dictation.recordAgain": "Record again",
  "chat.composer.dictation.stopToText": "Stop and transcribe",
  "chat.composer.dictation.stopToTextTitle": "Stop and put the text in the composer",
  "chat.composer.dictation.transcribeAndSend": "Transcribe and send",
  "chat.composer.templateVariables": "Fill template variables · /{slug}",
  "chat.composer.templateVariablePlaceholder": "Enter {name}",
  "chat.composer.insert": "Insert into composer",
  "chat.composer.cancel": "Cancel",
  "chat.composer.placeholder.default": "Type a message…",
  "chat.composer.placeholder.full": "What can I help you with? Use @ to pick a bot",
  "chat.composer.placeholder.agent": "Message {name}…",
  "chat.composer.placeholder.busySmartPortrait": "Type to interrupt…",
  "chat.composer.placeholder.busySmart": "Replying. Type to interrupt… (Esc to stop)",
  "chat.composer.placeholder.busyQueuePortrait": "Type to add to the queue…",
  "chat.composer.placeholder.busyQueue":
    "{subject}. Press Enter to queue… ({shortcut} to interrupt · Esc to stop)",
  "chat.composer.placeholder.busySmartSubject":
    "{subject}. Press Enter to send now… ({shortcut} to queue · Esc to stop)",
  "chat.composer.placeholder.replying": "Replying",
  "chat.composer.placeholder.replyingAgent": "{name} is replying",
  "chat.composer.busySendAria.queue": "Add to send queue",
  "chat.composer.busySendAria.smart": "Send now (smart interrupt or background)",
  "chat.composer.busySendTitle.queue": "Add to queue (Enter) · {shortcut} to interrupt",
  "chat.composer.busySendTitle.smart": "Send now (Enter) · {shortcut} to queue",

  // ── Errors ─────────────────────────────────────────────
  "errors.fallback": "Something went wrong. Please try again.",
  "errors.http401": "Your session has expired. Sign in again and retry.",
  "errors.http403": "Your account doesn't have permission to do this.",
  "errors.http404": "The requested item doesn't exist or has been removed.",
  "errors.http429": "Too many requests. Please try again shortly.",
  "errors.http5xx": "The service is temporarily unavailable. Please try again shortly.",
  "errors.http4xx": "The request was invalid. Check it and try again.",
  "errors.timeout": "The request timed out. Check your network and try again.",
  "errors.network": "Couldn't reach the service. Check your network and try again.",

  // ── Time formatting ────────────────────────────────────
  "time.justNow": "just now",
  "time.minutesAgo": "{count} min ago",
  "time.hoursAgo": "{count} hr ago",
  "time.yesterday": "yesterday",
  "time.dayBeforeYesterday": "2 days ago",
  "time.daysAgo": "{count} days ago",
  "time.yesterdayClock": "yesterday {clock}",
  "time.dayBeforeYesterdayClock": "2 days ago {clock}",
  "time.monthDayClock": "{month} {day}, {clock}",
  "time.yearMonthDayClock": "{month} {day}, {year}, {clock}",
  "time.monthDay": "{month} {day}",
  "time.yearMonthDay": "{month} {day}, {year}",

  // ── Not found ──────────────────────────────────────────
  "notFound.title": "Page not found",
  "notFound.description":
    "This address doesn't exist in this version. The link may be outdated, or a character may be mistyped.",
  "notFound.home": "Back to chat",
  "notFound.settings": "Open settings",
};
