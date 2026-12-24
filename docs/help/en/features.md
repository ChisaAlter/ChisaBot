# Features

## Bots and conversations

- Each bot has its own persona, model, skills, memory, and tool permissions. You can create, switch, and archive bots from the sidebar.
- Conversations support streaming replies, a thinking-process toggle, attachments, voice input, message branches, search, and export.
- Group chats let multiple bots collaborate in one conversation; group chats can be created through IM or the server API, and in-app entry points depend on the current version.

## IM integration

Supports Feishu, WeCom, DingTalk, QQ, Telegram, Slack, Discord, WeChat, and other channels (depending on the adapters enabled in your deployment). Add a connection in Settings → Connections → IM and enter platform credentials and allowed users/devices. See [docs/im.md](../../im.md) (Chinese) for detailed fields.

## Memory and skills

- **Memory**: bots can remember your preferences, project context, and long-term facts; view, edit, delete, or disable them in Settings → Memory.
- **Skills**: reusable instructions and tool combinations. Install, edit, import, and export them in Settings → Skills; the built-in `chisabot-manual` skill answers product usage questions.
- **MCP**: add MCP services in Settings → Connections → MCP and configure authentication and tool grants. Credentials are stored encrypted, and tool calls are governed by approvals and three-layer authorization.

## Approvals and security

- High-risk actions (running commands, writing files, accessing external services, using credentials) request approval according to rules.
- Configure allow/ask/deny rules, session-level grants, and auto-approval scope in Settings → Permissions.
- See [SECURITY.md](../../../SECURITY.md) for security boundaries and the threat model.

## Computer control and browser

- The computer panel shows browser pages, screenshots, and activity logs of what a bot is doing.
- Browser and computer execution is controlled by site blocks, egress policy, secret masking, and auditing; the `agent-computer` service must be enabled in the deployment for first use.

## Scheduled tasks and workflows

- **Scheduled tasks**: create one-time or recurring tasks in Settings → Scheduled tasks, choosing the bot, time zone, and instructions.
- **Workflows**: fixed multi-step processes that you can run and review in the Workflows page; supports approval nodes and constraint checks.

## Pages, sharing, and import/export

- **Pages**: bots can generate publishable HTML pages, managed in Settings → Pages.
- **Sharing**: package a bot configuration as a ZIP to share with friends, or generate a read-only conversation snapshot link; make sure no secrets or private data are included before sharing.
- **Import**: import chat history from Claude and other sources or ChisaBot export packages; review them in Settings → Import history.

## Clients

- **PC**: Windows / macOS desktop app with local mode, SSH tunnel, automatic updates, and Quick Ask.
- **Android**: native chat layer + WebView fallback, with push notifications and offline recovery.
- **Browser extension**: sidebar chat, text selection tools, full-page screenshots, and multimodal attachments.
- **Device nodes**: register local or remote machines as devices for bots to run tasks on; manage pairing and permissions in Settings → Devices.

## Usage and quotas

View daily/monthly token and request usage in Settings → Usage. Administrators can set user quotas in the admin console; requests are rejected when a quota is exhausted, so contact your administrator to adjust it.
