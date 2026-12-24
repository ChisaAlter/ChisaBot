# Troubleshooting

## Sign-in and permissions

| Symptom | Possible cause | What to do |
| --- | --- | --- |
| `/sign` says OAuth is not configured | No OAuth provider configured in the deployment | Use `/login` for the self-hosted gateway, or configure OAuth environment variables and restart |
| Immediately returned to the sign-in page after signing in | Cookies blocked, reverse proxy not forwarding cookies, clock skew | Check HTTPS, proxy headers, system time, and browser cookie settings |
| Permission denied / 403 | Account has the regular user role but is visiting an admin page | Ask an administrator to adjust your role in account management |
| Access revoked | Account removed by an administrator | Contact an administrator to restore it |

## Models and replies

| Symptom | Possible cause | What to do |
| --- | --- | --- |
| Says no model is configured | No default model or bot model set | Settings → Models, configure and test |
| 401 / 403 | Invalid API key or insufficient permissions | Re-enter the key and check the provider console |
| 429 / quota exhausted | Model rate limit or user quota exhausted | Wait and retry, switch models, or ask an administrator to adjust quota |
| Connection timeout | Network, proxy, SSRF guard, or unreachable address | Check server egress, proxy, and model address; don't enter a browser-local address in remote deployments |
| Reply interrupted | Network drop, service restart, or run timeout | Refresh the page; check Settings → Version & updates → Diagnostics and server logs |

## IM and connectors

- Confirm the connection is enabled, platform credentials haven't expired, and the allowed users/devices list includes the sender.
- Check that the callback/webhook URL is publicly reachable, the TLS certificate is valid, and the reverse proxy forwards the right path.
- Review recent errors in connection logs; platforms such as Feishu/WeCom require permissions and event subscriptions configured in their open platforms.
- MCP services: check the URL, auth headers, OAuth authorization, and network egress; re-probe tools in settings.

## Desktop and updates

- **Windows SmartScreen / macOS Gatekeeper prompts**: current installers may not be OS-signed/notarized; follow the release notes to choose "Run anyway" or download manually; in managed enterprise environments contact your administrator.
- **macOS automatic updates unavailable**: may fall back to manual installer downloads; see [docs/online-update.md](../../online-update.md) (Chinese).
- **Update failed**: check errors and diagnostic bundles in Settings → Version & updates; confirm disk space, network, and update source reachability.
- **Desktop local mode won't start**: check local data directory permissions, port conflicts, and logs; back up the data directory before reinstalling if needed.

## Data and performance

- **Slow page loads / laggy conversations**: clear browser cache, check server CPU/memory and database connection pool; archive old conversations with many attachments or long histories.
- **Database connection failed**: check `DATABASE_URL`, whether PostgreSQL is running, whether the pgvector extension is installed, and the `DATABASE_POOL_MAX` limit.
- **Disk usage growing**: check attachments, screenshots, local run events, and backups; adjust `LOCAL_EVENT_RETENTION_DAYS` / `LOCAL_EVENT_RETENTION_KEEP_RUNS` and `AUDIT_RETENTION_DAYS`.
- **Problems after upgrading**: follow [docs/upgrade.md](../../upgrade.md) (Chinese) to roll back to the previous version and restore a backup; don't downgrade across incompatible data formats.

## Collecting diagnostic information

1. Record the version and commit (Settings → Version & updates, or `/api/version`).
2. Export client diagnostic logs (Settings → Version & updates → Client diagnostic logs).
3. Record reproduction steps, browser/client version, and deployment type (Docker / desktop local / hosted).
4. Remove secrets, tokens, and personal data before posting to [GitHub Issues](https://github.com/ChisaAlter/ChisaBot/issues) or the support email.
