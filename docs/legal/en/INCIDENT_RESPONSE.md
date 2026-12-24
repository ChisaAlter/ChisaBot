# Incident Response and Data Breach Notification Process

> **Template notice**: This is an incident response and data breach notification process template for customers and regulatory requirements and has not been reviewed by a licensed attorney. Before public release, the operating entity should complete contacts, notification deadlines, and regulatory communication arrangements, and keep them consistent with the [Support and SLA](../../support/sla.md), [DPA](DPA.md), and contract terms. For the operations runbook see [Incident Response Process](../../support/incident-response.md) (Chinese). [简体中文](../INCIDENT_RESPONSE.md)

## 1. Purpose and scope

This process applies to security incidents and personal data breaches in ChisaBot hosted services and infrastructure we control, including unauthorized access, credential leaks, data breaches, service outages, and supply-chain incidents. Security incidents in self-hosted deployments are the deployer's responsibility; we may provide support and advice under contract.

## 2. Incident severity

| Level | Examples | Response target |
| --- | --- | --- |
| SEV-1 | Confirmed or highly suspected personal data breach, unauthorized access, or full outage of core services | Activate incident command immediately; notify affected customers (paid/contract customers) within 1 hour |
| SEV-2 | Risk to some user data, or major unavailability of core features | Respond within 4 hours and assess notification obligations |
| SEV-3 | Localized failure or avoidable security issue | Handle within 1 business day |
| SEV-4 | Low-risk issues, documentation/configuration suggestions | Regular schedule |

## 3. Roles and responsibilities

| Role | Responsibility | Contact |
| --- | --- | --- |
| Incident Commander (IC) | Command, decisions, escalation | `[placeholder]` |
| Security Lead | Investigation, forensics, containment, and notification content | `security@chisabot.dev` |
| Communications Lead | Customer, public, and status page communication | `[placeholder]` |
| Legal / DPO | Notification obligations, regulatory communication, and contract interpretation | `[placeholder]` |
| Engineering on-call | Fix, recovery, and verification | `[placeholder]` |

## 4. Response process

1. **Detection and reporting**: monitoring alerts, user reports, security researcher reports, or internal discovery. Record discovery time, source, scope, and known facts.
2. **Triage and severity**: the on-call engineer confirms the level and assigns the IC and Communications Lead; SEV-1/SEV-2 escalate immediately to the Security Lead.
3. **Containment**: isolate affected instances, revoke credentials and sessions, block attack sources, roll back changes; preserve logs, audit records, and evidence chains without destroying the scene.
4. **Investigation and remediation**: identify root cause, fix and verify; publish security updates or hotfixes if needed, and assess whether keys need rotation.
5. **Notification**: notify affected customers, regulators, and partners as required by law and contract; notification does not delay necessary containment, and updates are provided in stages when information is incomplete.
6. **Recovery and monitoring**: restore service, monitor metrics and audit logs, and confirm no residual risk.
7. **Retrospective**: complete a blameless retrospective within 5 business days, recording timeline, root cause, impact, improvements, owners, and deadlines; update this process and the security whitepaper if needed.

## 5. Data breach notification

### 5.1 Notification deadlines

- **GDPR (EU/UK)**: report to the supervisory authority within **72 hours** of becoming aware of a personal data breach (unless unlikely to result in risk); notify high-risk data subjects without undue delay.
- **PIPL (mainland China)**: take immediate remedial measures and notify the department performing personal information protection duties and affected individuals as required; use public announcement when individual notification is impractical.
- **Contract/DPA**: as a processor, notify the controller (customer) within `[24/48/72]` hours of becoming aware and assist with its notification obligations.
- **Other jurisdictions**: follow deadlines under applicable law and contract.

### 5.2 Notification content

Notifications should include (provide known facts first and supplement later if incomplete):

- when the incident occurred, was discovered, and its current status;
- the nature and possible impact of the incident;
- the categories, approximate volume, and scope of affected data subjects;
- containment and remedial measures taken or planned;
- self-protection measures data subjects can take;
- a contact (Security Lead/DPO) and follow-up update schedule.

### 5.3 Notification channels

- Affected customers: the notification email/contact in the contract, with phone or in-service announcement if needed;
- Regulators: channels and formats required by applicable law;
- Public: status page or security advisory (without exploitable details or personal data).

## 6. Communication templates

**Initial notification**: We discovered `[incident]` at `[time]`, affecting `[scope]`. We have taken `[measures]`. Please `[user action]`. Contact: `security@chisabot.dev`. Further updates will be provided by `[time]`.

**Resolution notification**: The incident was resolved at `[time]`. Root cause: `[summary]`. Impact: `[scope]`. Follow-up: `[improvements and timing]`. A retrospective report is available on request.

## 7. Evidence and records

- Retain incident timelines, alerts, audit logs, change records, notification records, and decision records;
- Evidence access is controlled by least privilege, avoiding disclosure of personal data or exploitable details in public channels;
- Cooperate with law enforcement or regulatory investigations as required by law and retain records.

## 8. Exercises and improvement

Conduct at least one tabletop or failure exercise per year covering data breaches, service outages, and credential leaks; after exercises update contacts, processes, and tools, and record improvements.

## 9. Related documents

- [Incident Response Process (operations runbook)](../../support/incident-response.md) (Chinese)
- [Support and SLA](../../support/sla.md) (Chinese)
- [Data Processing Agreement (DPA)](DPA.md)
- [Privacy Policy](PRIVACY.md)
- [Trust Center](TRUST.md)
- [Security Whitepaper](SECURITY_WHITEPAPER.md)
- [Security model and vulnerability reporting](../../../SECURITY.md)
