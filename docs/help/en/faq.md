# Frequently Asked Questions (FAQ)

## Account and sign-in

**Q: The sign-in page only shows OAuth and no username/password fields?**  
A: OAuth deployments use `/sign`; self-hosted gateway username/password sign-in is at `/login`. If neither entry works, contact your deployment administrator to check the authentication configuration.

**Q: I forgot my password. What now?**  
A: The current self-hosted gateway requires an administrator to generate a reset link; for OAuth deployments, recover through your identity provider. Administrators can reset local account passwords in account management.

**Q: How do I export or delete my data?**  
A: Open Settings → Account & data. Export produces JSON (secrets and binary files are excluded); deletion requires entering your email and `DELETE` to confirm. Audit logs are retained under the retention policy.

## Models and conversations

**Q: Why doesn't the bot reply, or why does it say no model is configured?**  
A: Configure an available model in Settings → Models and test connectivity; check whether your quota is exhausted, whether the model provider is reachable, and whether the API key is valid.

**Q: Why can't I connect to "local Ollama" in a remote deployment?**  
A: "Local" means the server itself. In remote deployments, enter an address the server can reach and make sure Ollama listens on the right network interface.

**Q: Why does the bot ask for approval?**  
A: High-risk tool calls require confirmation by default. Adjust rules in Settings → Permissions; do not enable auto-approval for untrusted content.

**Q: Where is the thinking process?**  
A: Hidden by default. Turn on Show thinking process in Settings → General → Chat & privacy to show it inside AI reply bubbles.

## Memory, skills, and MCP

**Q: The bot remembered something it shouldn't have?**  
A: Delete the entry in Settings → Memory or turn memory off. Memory is isolated per user and not shared across users.

**Q: How can I make the bot better understand ChisaBot itself?**  
A: The built-in `chisabot-manual` skill contains the product manual; enable it in the bot's skills.

**Q: MCP service connection failed?**  
A: Check the URL, authentication method, network, and certificates; view recent errors and re-probe tools in MCP settings. OAuth services need authorization completed.

## IM and notifications

**Q: The IM bot isn't receiving messages?**  
A: Check that the connection is enabled, platform credentials haven't expired, the allowed users/devices list includes the sender, the callback URL is publicly reachable, and review connection logs.

**Q: Too many notifications?**  
A: Adjust summaries, quiet hours, and event types in Settings → Notifications.

## Data and security

**Q: Where is data stored?**  
A: Self-hosted deployments store data in your PostgreSQL / PGlite and file directories; desktop local mode stores data in the local data directory. See the [Privacy Policy](../../legal/en/PRIVACY.md).

**Q: Does ChisaBot send data upstream?**  
A: Only the models/connectors you configure receive the corresponding requests; DSH upstream telemetry is off by default and must be explicitly enabled.

**Q: How do I report a security vulnerability?**  
A: Use the private channel described in [SECURITY.md](../../../SECURITY.md); do not paste secrets or exploit details in public issues.

## Billing and support

**Q: How do I get a refund?**  
A: See the [Refund Policy](../../legal/en/REFUND.md).

**Q: How do I get support?**  
A: See [SUPPORT.md](../../../SUPPORT.md) and the [support SLA](../../support/sla.md) (Chinese).
