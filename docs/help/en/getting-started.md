# Getting Started

## 1. Open ChisaBot

- **Self-hosted / hosted Web**: open your deployment address in a browser. The self-hosted gateway account sign-in page is usually `/login`; OAuth deployments use `/sign`.
- **Desktop**: download the Windows / macOS installer from [GitHub Releases](https://github.com/ChisaAlter/ChisaBot/releases). The desktop app can connect to a remote server or use the built-in local server (PGlite).
- **Android**: download the APK from Releases and allow installation when prompted; on first launch, enter the server address and sign in.
- **Browser extension**: load the `browser-extension/` build in Chrome / Edge developer mode, or install it as described in the release notes.

## 2. Complete onboarding

New accounts enter the setup wizard on first sign-in:

1. **Welcome**: learn what ChisaBot can do;
2. **Model**: choose or enter a model endpoint (you can skip and configure it later in Settings → Models);
3. **Finish**: enter the workspace.

You can reopen the wizard at any time from the account menu or Settings. If you skip model setup, chat will prompt you to configure a model first.

## 3. Configure a model

Open Settings → Models:

- Use a model connection provided by your administrator, or add your own OpenAI / Anthropic / DeepSeek / Ollama-compatible endpoint;
- In remote deployments, `127.0.0.1` refers to the server itself, not your browser computer;
- After saving, click Test to verify connectivity;
- Each bot can override the model in Settings → Agents or in its own settings.

## 4. Start your first conversation

- The default bot shows 4 starter examples: organize to-dos, summarize meeting notes, polish text, and plan the week. Click one to send it.
- Type a message in the composer and press Enter to send; Shift+Enter inserts a newline.
- When a bot calls tools, writes files, or accesses external services, it asks for confirmation according to your approval rules. Adjust rules in Settings → Permissions.

## 5. Common settings

| What you want to do | Where to go |
| --- | --- |
| Change theme, language, or shortcuts | Settings → General |
| Manage bots, models, skills, or memory | Settings → Models / Skills / Memory |
| Connect IM (Feishu, WeCom, Telegram, etc.) | Settings → Connections → IM |
| Configure scheduled tasks | Settings → Scheduled tasks |
| View usage and quotas | Settings → Usage |
| Export or delete account data | Settings → Account & data |
| Check version, updates, and diagnostics | Settings → Version & updates |
| Help, terms, and open-source licenses | Settings → Help & about |

## 6. Next steps

- [Features](features.md)
- [FAQ](faq.md)
- [Troubleshooting](troubleshooting.md)
