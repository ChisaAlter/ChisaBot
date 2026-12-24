# ChisaBot Subprocessor List

> **Template notice**: This is a subprocessor list template for hosted services. Self-hosted deployments do not involve our subprocessors; before a hosted deployment launches, the operating entity should fill in every `[placeholder]` based on the actual cloud, model, monitoring, and support tools purchased, and notify customers before changes under Section 4 of the [DPA](DPA.md). [简体中文](../SUBPROCESSORS.md)

## 1. Scope

- **Self-hosted deployments**: the server, database, object storage, and third-party connectors are chosen and managed by the deployer; we are not a processor and do not use the subprocessors below to process your data.
- **Hosted deployments**: we may use the categories of subprocessors below to provide hosted services. Specific vendors, locations, and contractual safeguards will be updated at launch.

## 2. Subprocessor categories

| Category | Purpose | Data categories processed | Location | Safeguards |
| --- | --- | --- | --- | --- |
| Cloud infrastructure provider `[Vendor placeholder]` | Compute, storage, database, backups | Accounts, conversations, memories, attachments, audit logs, and logs | `[Region placeholder]` | DPA, encryption, access control, backup rotation |
| Model inference provider `[Vendor placeholder]` | Model inference configured by the customer | Prompts and context (provider chosen by the customer) | `[Region placeholder]` | Per customer configuration; local models or self-hosted endpoints available |
| Search / media / connector services `[Vendor placeholder]` | Search, media, and connectors enabled by the customer | Queries, media inputs, and connector data | `[Region placeholder]` | Enabled by the customer and subject to their terms; built-in fetching off by default |
| Monitoring and logging service `[Vendor placeholder]` | Operations monitoring, alerts, and troubleshooting | Redacted service logs and metrics | `[Region placeholder]` | Redaction, minimization, retention limits, access control |
| Email / support ticketing service `[Vendor placeholder]` | Support and incident notifications | Contact information, ticket content | `[Region placeholder]` | Access control, confidentiality obligations, retention limits |
| Payment and billing service `[Vendor placeholder]` | Subscriptions, invoices, and payments (if enabled) | Billing and contact information (no model conversation content) | `[Region placeholder]` | Payment card industry compliance, contractual safeguards |

## 3. Third-party data flows (configurable in the product)

The following outbound destinations are explicitly configured or enabled by the deployer or user. They are not our default subprocessors, but they may receive the corresponding data:

- **Model providers**: the OpenAI, Anthropic, DeepSeek, or local model endpoint you configure receives prompts and context.
- **Search services**: the external search API you configure receives queries; built-in DuckDuckGo/Bing HTML fetching is off by default and requires explicit opt-in.
- **Weather services**: when the weather widget is enabled, public weather services such as Open-Meteo receive the location/coordinate parameters needed for the query.
- **Link previews**: target web pages are accessed when a preview is requested, subject to SSRF protection.
- **GitHub**: update checks and update manifest downloads; no user content is included.
- **IM platforms and MCP services**: IM platforms, MCP services, and connectors you enable process data under their own terms.

## 4. Change notification

Before adding or replacing a subprocessor for hosted deployments, we will notify customers in advance by email or in-service announcement and provide a reasonable objection period; customers may object or terminate the service under the [DPA](DPA.md). In self-hosted deployments the deployer is responsible for its own third-party choices.

## 5. Cross-border transfers

If a hosted deployment transfers personal data outside your region, we will use transfer mechanisms required by applicable law (such as standard contractual clauses, separate consent, or security assessments) and document the transfer paths and safeguards in the DPA annex.

## 6. Related documents

- [Data Processing Agreement (DPA)](DPA.md)
- [Privacy Policy](PRIVACY.md)
- [Trust Center](TRUST.md)
- [Security Whitepaper](SECURITY_WHITEPAPER.md)
- [Incident Response and Breach Notification](INCIDENT_RESPONSE.md)
