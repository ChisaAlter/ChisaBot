# Known Issues and Limitations

This page records known issues, product limitations, and workarounds for the current version (0.1.226 and subsequent patches). It will be updated as issues are fixed. [简体中文](../known-issues.md)

## Platforms and distribution

- **Windows / macOS installers are not OS code-signed/notarized**: first installs may show SmartScreen or Gatekeeper prompts; managed enterprise devices may block execution. Signing and notarization are planned for a future release.
- **macOS automatic updates**: may currently fall back to manual installer downloads; watch Releases and [online updates](../../online-update.md) (Chinese).
- **DSH dependencies are pre-release**: `runtime/dsh` uses `@deepseek-ai/dsh* 0.2.2-rc.1` and will be upgraded and regression-tested after an upstream stable release; evaluate the risk for production deployments.
- **LibreOffice engine (MPL-2.0)**: distributed with platform packages; see [platform distribution licenses](../../platform-licensing.md) (Chinese) for source availability.

## Accounts and authentication

- **Local-account 2FA supports TOTP, but WebAuthn/Passkey is not available yet**: both the main server's local accounts (`CHISABOT_LOCAL_AUTH=1`) and the standalone sign-in gateway support TOTP plus backup codes; deployments that already have an IdP should still use OIDC to inherit IdP MFA.
- **Password reset**: with SMTP and an account email configured (and self-service reset enabled on the gateway), the sign-in page sends a one-time reset link; otherwise an administrator generates the reset link. OAuth accounts recover through the IdP.
- **Teams/organizations and SCIM/SAML**: roles are currently `admin` / `user`; team-level quotas, SCIM automation, and SAML are not yet available.

## Product features

- **In-app group chat creation**: group chats are mainly created through IM or the server API; in-app entry points depend on the current version.
- **i18n**: the interface and documentation are primarily Chinese; English UI and docs are being rolled out incrementally (core screens and English docs are available; remaining screens fall back to Chinese).
- **Billing and plans**: quotas are currently set manually by administrators; online subscriptions/payments/invoices are not built in yet.
- **Public sharing governance**: page share links do not yet have expiry/password/access statistics; confirm shared content contains no sensitive information.
- **Browser extension permissions**: the extension needs broad site permissions and debugging capability for page actions; evaluate browser policies in enterprise environments.

## Data and operations

- **Audit logs are retained for 365 days by default**: administrators can change the retention period or keep them permanently on the Activity log page, and deployers can override the default with `AUDIT_RETENTION_DAYS`; deleting an account does not delete audit logs.
- **Account deletion is best-effort transactional deletion**: deletion cleans personal data and keeps audit logs; in rare cases involving foreign keys or shared resources, a few shared credentials may remain. Check the result after deletion or contact an administrator.
- **Local run events**: retained for 14 days or the last 2 runs by default; configurable via environment variables.
- **Backup and restore**: mainly CLI and scripts; the admin console does not yet provide a complete UI.

## Security boundaries

- Model output may be inaccurate or affected by prompt injection; high-risk actions must rely on approvals and least privilege.
- The bot working directory is not a security sandbox; processes under the same OS user can read files that user can read.
- See [SECURITY.md](../../../SECURITY.md) for the full threat model and out-of-scope protections.
