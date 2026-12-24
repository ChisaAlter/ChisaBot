# ChisaBot Trust Center

> **Template notice**: This is a trust center template for customers and procurement teams and has not been reviewed by a licensed attorney or compliance advisor. Before public release, the operating entity should fill in every `[placeholder]` (company entity, registered location, certification status, contact email, etc.) and ensure consistency with the [Privacy Policy](PRIVACY.md), [Data Processing Agreement](DPA.md), [Security Whitepaper](SECURITY_WHITEPAPER.md), and the actual deployment. [简体中文](../TRUST.md)

## 1. How we protect your data

ChisaBot is a self-hosting-first AI workspace. You can deploy the server on your own server or computer, or use a hosted deployment. In either form, the security design follows the same principles:

- **Minimal exposure by default**: the server listens only on loopback by default; public deployments require explicit reverse proxy, TLS, and origin validation configuration.
- **Credential encryption**: model, connector, IM, MCP, and push credentials are encrypted at rest with deployment-level AES-256-GCM; keys never enter logs, audit payloads, or export files.
- **Controlled execution**: browser, file, command, and external connector calls go through policies, approvals, and auditing; untrusted web pages, IM messages, and tool outputs are wrapped as untrusted content to reduce prompt injection risk.
- **Traceability**: key operations are written to append-only audit logs, filterable by date, actor, target, and event type, and exportable as CSV / JSON.
- **Deletable and portable**: users can export personal data as JSON or permanently delete their account in Settings → Account & data; administrators can view and adjust audit retention in the admin console.
- **No outbound data by default**: DSH upstream telemetry and session logs are off by default; built-in search fetching is off by default and requires an external search API or explicit opt-in.

See the [Security Whitepaper](SECURITY_WHITEPAPER.md) and [SECURITY.md](../../../SECURITY.md) for full technical details.

## 2. Data flows and sub-processors

| Scenario | Recipient | Notes |
| --- | --- | --- |
| Model inference | The model provider you configure (or a local model) | Prompts and context are sent to the model endpoint you choose; in self-hosted deployments you choose the provider |
| Search and web reading | The search API you configure / target websites | Built-in DuckDuckGo/Bing HTML fetching is off by default; queries are sent to the selected search service |
| IM and connectors | IM platforms, MCP services, and connectors you enable | Explicitly configured and authorized by the deployer or user |
| Weather and location | Public weather services such as Open-Meteo | Only the location/coordinate parameters needed for the query are sent (if enabled) |
| Link previews | Target web pages | Target addresses are accessed only when you or a bot request a preview, subject to SSRF protection |
| Update checks | GitHub | Checks versions and downloads update manifests; no user content is included |
| Hosted infrastructure | Cloud infrastructure, monitoring, and logging services | Applies to hosted deployments only; see the [Subprocessor List](SUBPROCESSORS.md) |

In self-hosted deployments the deployer chooses and manages the third-party connections above; we access your deployment only when authorized to provide support.

## 3. Data retention and deletion

- Accounts, bots, conversations, memories, skills, scheduled tasks, connections, and devices: retained while the account exists and deleted when the account is deleted.
- Audit logs: retained for **365 days** by default; administrators can change the retention period (1–3650 days) or explicitly keep them permanently on the Activity log page in the admin console; deployers can also set the default with `AUDIT_RETENTION_DAYS`. Audit rows are append-only and are not deleted with accounts.
- Local run events: retained for 14 days or the last 2 runs per conversation by default; configurable.
- Backups: retained per the deployment's backup rotation cycle; residual data in backups is cleared within the rotation cycle.

See [Data retention and account deletion](../../data-retention.md) (Chinese) for details.

## 4. Incident response and breach notification

We handle security incidents under the [Incident Response and Breach Notification Process](INCIDENT_RESPONSE.md): triage, containment, investigation, notification, recovery, and retrospective. In a personal data breach we notify affected customers and regulators (where applicable) within the time limits required by law and contract, providing the nature of the incident, affected data, measures taken, and a contact. Specific notification deadlines for paid customers follow the contract and DPA.

## 5. Compliance roadmap

> The following is planned status and does not represent an obtained certification; the operating entity should confirm before any public statement.

| Item | Current status | Plan |
| --- | --- | --- |
| Privacy Policy / Terms of Service / DPA / Cookie / Refund / EULA | Templates provided; legal review and entity details pending | Complete legal review before public release |
| Subprocessor list and cross-border transfer description | Template provided | Update once hosted deployment vendors are finalized |
| Security whitepaper and trust center | Provided | Updated with releases |
| SOC 2 Type II / ISO 27001 | Not started | Evaluate before scaling hosted services |
| MLPS / ICP filing | Not started | Complete per regulatory requirements for hosted services in mainland China |
| Third-party penetration test | Not performed | Arrange before paid launch and retain summary reports |

## 6. Vulnerability reporting and security contact

- Preferred channel: private report via [GitHub Security Advisories](https://github.com/ChisaAlter/ChisaBot/security/advisories/new).
- Security contact email: `security@chisabot.dev` (PGP details in [SECURITY.md](../../../SECURITY.md)).
- Response expectations: acknowledge within 2 business days and provide an initial assessment within 7 business days; see [SECURITY.md](../../../SECURITY.md) for details.

## 7. Related documents

- [Security Whitepaper](SECURITY_WHITEPAPER.md)
- [Privacy Policy](PRIVACY.md)
- [Data Processing Agreement (DPA)](DPA.md)
- [Subprocessor List](SUBPROCESSORS.md)
- [Incident Response and Breach Notification](INCIDENT_RESPONSE.md)
- [Data retention and account deletion](../../data-retention.md) (Chinese)
- [Security model and threat model](../../../SECURITY.md)
