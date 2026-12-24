# ChisaBot Privacy Policy

> **Template notice**: This is a pre-release privacy policy template and has not been reviewed by a licensed attorney. Before public release, legal counsel should review it against the actual operating entity, deployment model, target markets, and data flows, and fill in every `[placeholder]`. [简体中文](../PRIVACY.md)

**Effective date**: [Effective date]  
**Operating entity**: [Operating entity name]  
**Registered address**: [Registered address]  
**Contact email**: [Contact email]  
**Data Protection Officer (DPO)**: [DPO name/email, if applicable]

## 1. What data we process

ChisaBot supports self-hosted and hosted deployments. The table below describes the categories of data the Service may process, the purposes, and retention. In self-hosted deployments data is stored on infrastructure you control, and we access it only when authorized to provide support.

| Category | Examples | Purpose | Default retention |
| --- | --- | --- | --- |
| Account and identity data | Email, name, avatar, role, sign-in times, OAuth identifiers | Authentication, access control, account management | While the account exists; deleted after account deletion |
| Conversation and bot data | Messages, bot configuration, group chats, attachment metadata | Providing chat and collaboration features | While the account exists; deleted after account deletion |
| Memory and skills | Memory notes, skill definitions, prompt templates | Personalization and capability extension | While the account exists; deleted after account deletion |
| Connections and credentials | IM/model/MCP connection settings, encrypted credentials, device tokens | Connecting external services, device pairing | While the account exists; deleted after account deletion |
| Usage and billing | Token usage, request counts, quotas | Billing, quota, and cost management | As required for billing and compliance |
| Audit logs | Actor, event type, target, time, result | Security auditing, compliance, incident investigation | 365 days by default; administrators can change it in the admin console (1–3650 days) or keep it permanently; `AUDIT_RETENTION_DAYS` can override the default |
| Local run events | Run events, snapshots, branch state | Conversation recovery and troubleshooting | 14 days or the last 2 runs by default; configurable |
| Diagnostics and logs | Redacted errors, service logs | Troubleshooting and security protection | Per operations policy |

## 2. Purposes and legal bases

We process data on the following bases:

- **Contract performance**: providing the Service and features you request;
- **Legitimate interests**: keeping the Service secure, preventing abuse, improving the product, and troubleshooting;
- **Legal obligations**: meeting tax, audit, cybersecurity, and regulatory requirements;
- **Consent**: processing specific data (such as optional telemetry or diagnostic uploads) with your explicit consent.

## 3. Models and third-party services

- Model providers you configure (such as OpenAI, Anthropic, DeepSeek, or local models) receive the prompts and context you send to them. Review their privacy policies and data processing terms.
- IM platforms, MCP services, search/media services, and websites targeted by browser or computer control process data under their own rules.
- ChisaBot disables DSH upstream telemetry and session log uploads by default; data is sent only when you explicitly enable `CHISABOT_DSH_TELEMETRY=1` or `CHISABOT_DSH_SESSION_LOG=1`.
- See the [Subprocessor List](SUBPROCESSORS.md) and [Data Processing Agreement](DPA.md) for the subprocessor list and cross-border transfer arrangements.

## 4. Sharing and disclosure

We do not sell your personal data. We share it only:

- with sub-processors and third-party services necessary to provide the Service;
- when you instruct or authorize us to share it;
- when required by law, judicial, or regulatory authorities;
- to protect the rights, safety, and property of us, users, or the public;
- in a merger, acquisition, or asset transfer, subject to confidentiality.

## 5. Storage and security

- We use transport encryption (HTTPS/TLS), encryption at rest (deployment-level AES-GCM for credentials and keys), access control, least privilege, audit logs, and backups.
- Security of self-hosted deployments is the deployer's responsibility; [SECURITY.md](../../../SECURITY.md) describes security boundaries and recommendations.
- In a security incident we will notify affected parties promptly as required by law and contract and take remedial measures; see [Incident Response and Breach Notification](INCIDENT_RESPONSE.md) for the process.

## 6. Retention and deletion

- Account data is retained while the account exists; you can export a JSON backup and permanently delete your account in Settings → Account & data.
- Deleting your account deletes your bots, conversations, memories, skills, scheduled tasks, credentials, devices, and attachments; audit logs are retained under the retention policy (365 days by default; administrators can change it in the admin console or keep them permanently) for security and compliance.
- Local run events are retained for 14 days or the last 2 runs by default, configurable via `LOCAL_EVENT_RETENTION_DAYS` and `LOCAL_EVENT_RETENTION_KEEP_RUNS`.
- Residual data in backups is cleared within the backup rotation cycle.
- See [docs/data-retention.md](../../data-retention.md) for details (Chinese).

## 7. Your rights

Depending on applicable law (such as GDPR, PIPL, or CCPA), you may have the right to:

- access, copy, and export personal data;
- correct inaccurate data;
- delete personal data;
- restrict or object to processing;
- withdraw consent;
- data portability;
- lodge a complaint with a supervisory authority.

You can export or delete data yourself in Settings → Account & data, or contact [Contact email]. We will respond within the statutory period and may verify your identity.

## 8. Cross-border transfers

If data needs to be transferred outside your region, we will use mechanisms required by applicable law (such as standard contractual clauses, separate consent, or security assessments) and describe them in the DPA.

## 9. Children

The Service is not directed to children below the legal age. We do not knowingly collect children's personal data; if you become aware of it, contact us to delete it.

## 10. Policy updates

We may update this policy and notify you on the page or in the Service. Material changes will be announced in advance.

## 11. Contact

For privacy questions, contact: [Contact email]. For security and compliance information see the [Trust Center](TRUST.md), [Security Whitepaper](SECURITY_WHITEPAPER.md), and [Subprocessor List](SUBPROCESSORS.md).
