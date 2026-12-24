# ChisaBot Data Processing Agreement (DPA)

> **Template notice**: This is a data processing agreement template for enterprise customers and has not been reviewed by a licensed attorney. Before signing, legal counsel should review it against the actual operating entity, customer location, processing scope, and cross-border arrangements, and fill in every `[placeholder]`. [简体中文](../DPA.md)

**Effective date**: [Effective date]  
**Processor**: [Operating entity name], registered address [Registered address]  
**Controller**: Customer name and address as set out in the order or master agreement  
**Contact email**: [Contact email]

## 1. Definitions

Terms such as "personal data", "processing", "data subject", "controller", "processor", "sub-processor", and "cross-border transfer" have the meanings given under applicable data protection law (such as GDPR or PIPL). "Service" means the ChisaBot software, hosted services, and related support.

## 2. Scope and purpose of processing

| Item | Details |
| --- | --- |
| Purpose | Provide, maintain, protect, and support the ChisaBot Service |
| Data categories | Account and identity data, conversation and bot data, memory and skills, connections and credentials, usage and audit logs, diagnostic logs |
| Data subjects | Customer employees, authorized users, and customer end users |
| Processing period | The service term and the deletion/return period agreed in this DPA |
| Special categories | Not processed in principle; if the customer enters them, the customer must obtain a lawful basis and apply additional safeguards |

## 3. Processor obligations

1. Process personal data only on the controller's documented instructions and under the master agreement, unless required by law.
2. Apply appropriate technical and organizational measures, including access control, encryption, auditing, backups, and vulnerability management.
3. Ensure authorized personnel are bound by confidentiality and trained.
4. Assist the controller in responding to data subject rights requests (access, correction, deletion, export, restriction, etc.).
5. Notify the controller within [24/48/72] hours of becoming aware of a personal data breach, including the nature of the incident, affected data, measures taken, and a contact.
6. Assist the controller with data protection impact assessments (DPIAs) and regulatory communications.
7. On termination, delete or return personal data as the controller chooses and delete residual copies (except where retention is required by law).

## 4. Sub-processors

The controller authorizes the processor to use the subprocessors listed in the [Subprocessor List](SUBPROCESSORS.md). The processor will notify the controller before changes and provide a reasonable objection period.

| Sub-processor | Purpose | Location | Safeguards |
| --- | --- | --- | --- |
| [Cloud infrastructure provider] | Hosting, storage, backups | [Region] | DPA, encryption, access control |
| [Model provider] | Model inference | [Region] | Per customer configuration; local models available |
| [IM / search / media service] | Connectors configured by the customer | [Region] | Enabled by the customer and subject to their terms |
| [Monitoring and logging service] | Operations and troubleshooting | [Region] | Redaction, minimization, retention limits |

See the [Subprocessor List](SUBPROCESSORS.md) for full categories, third-party data flows, and change notification. In self-hosted deployments the customer chooses its own infrastructure and third-party connectors, and the processor is not responsible for those third-party processors.

## 5. Cross-border transfers

If personal data is transferred from the EEA, the UK, mainland China, or another restricted region to another region, the processor will use transfer mechanisms required by applicable law (such as standard contractual clauses, separate consent, security assessments, or certifications) and document the transfer paths and safeguards in an annex.

## 6. Security incidents

The processor will maintain an incident response process covering detection, containment, forensics, recovery, and notification; see [Incident Response and Breach Notification](INCIDENT_RESPONSE.md). Notification will include:

- when the incident occurred and was discovered;
- the categories and approximate volume of affected data;
- possible impacts and risks;
- remedial measures taken or planned;
- a processor contact for the controller.

## 7. Audit and compliance

The processor will provide necessary compliance information (such as the [Security Whitepaper](SECURITY_WHITEPAPER.md), [Trust Center](TRUST.md), third-party audit reports, and penetration test summaries) and allow the controller or its auditors to audit with reasonable advance notice, at the controller's expense, without compromising service security or other customers' data.

## 8. Liability and indemnity

Liability of the parties is as set out in the master agreement; absent a master agreement, the limitation of liability in the [Terms of Service](TERMS.md) and applicable law apply.

## 9. Term and termination

This DPA takes effect on the effective date and remains in force until the Service ends and data processing is complete. Provisions on confidentiality, liability, and data deletion survive termination.

## 10. Annexes

- Annex A: Processing activities and data inventory (see Section 1 of the [Privacy Policy](PRIVACY.md))
- Annex B: Technical and organizational measures (access control, encryption, logging, backups, vulnerability management, personnel confidentiality)
- Annex C: Sub-processor list (see Section 4)
- Annex D: Cross-border transfer mechanisms (as applicable to the customer)

**Signatures**:

Controller: ____________________ Date: __________  
Processor: ____________________ Date: __________
