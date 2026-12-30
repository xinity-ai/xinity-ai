# Authentication & Authorization

For development setup and project structure, see the [dashboard README](../../packages/xinity-ai-dashboard/README.md). For instance-level SSO and user management, see [Instance Administration](instance-administration.md).

## Authentication Methods

The dashboard supports multiple authentication methods, all managed through [Better Auth](https://www.better-auth.com/):

### Email and password

The default method. Email verification is required when an SMTP server is configured (`MAIL_URL`). Signup can be restricted to invite-only via the `SIGNUP_ENABLED` environment variable. In invite-only mode, only users with a pending organization invitation can register.

Invitations are listed on the Organizations page only once the email address is verified, so registering someone else's address shows nothing. Without mail, the invited person joins by opening the invitation link, which the inviter copies from the organization's pending invitations and sends them. With mail, an invitation can be accepted only after the address is verified.

Admin-created users receive a temporary password and are redirected to change it on first login.

### SSO (OIDC)

Enterprise single sign-on via OIDC identity providers. Providers can be configured at the instance level or per-organization (with the `sso` license feature); per-organization self-management of providers additionally requires the `sso-self-manage` license feature (see [Instance Administration](instance-administration.md#organization-management)). Users provisioned through SSO are assigned the `pending` role by default. See [Instance Administration](instance-administration.md) for provider management.

**Domain verification** is required before users can sign in through a provider. After registering a provider, an admin must add a DNS TXT record to the provider's email domain and verify it through the dashboard. This ensures the admin controls the domain whose users will be trusted for account linking. Sign-in is always blocked while a provider's domain remains unverified.

**Account linking:** when a user signs in via SSO with an email that matches an existing account, the accounts are linked automatically only if that existing account's own email is already verified and the SSO email's domain matches the provider's verified domain. The identity provider's own `email_verified` claim is not trusted. Users who sign in through a provider with an email in its verified domain have their email marked as verified.

### Passkeys (WebAuthn/FIDO2)

Users can register hardware security keys or platform authenticators (Touch ID, Windows Hello) for passwordless login. Passkeys are managed in Settings > Authentication.

### Two-factor authentication (TOTP)

Users can enable time-based one-time passwords as a second factor for email/password sign-in. Setup is in Settings > Authentication and requires scanning a QR code with an authenticator app (Google Authenticator, Authy, 1Password, etc.). Ten single-use backup codes are generated at setup time for recovery.

### SSO only

Setting `INTERNAL_SIGNIN_ENABLED` to `false` turns off every sign-in method that relies on an account held by the instance: email and password, passkeys and two-factor authentication. Users then sign in through SSO only. The login page shows just the SSO providers, signup and password resets are refused, and instance admins can no longer create users with a temporary password. Existing sessions stay valid until they expire.

Configure and verify an SSO provider before turning internal sign-in off. Set the variable to `@dynamic` to switch it from the dashboard's configuration page. If SSO stops working, set it back to `true` in the environment and restart the dashboard to regain access.

When 2FA is enabled, the login flow prompts for a 6-digit code after entering credentials. Users can also authenticate with a backup code if the authenticator app is unavailable. Trusted device cookies are not currently configured.

2FA applies to email/password sign-in only. SSO and passkey logins bypass it.

### Rate limiting

Each client address may make 3 sign-in requests to the same endpoint within 10 seconds. Raise `SIGN_IN_RATE_LIMIT` if many users sign in at the same time from behind one shared address.

### API keys

Two types of API keys serve different purposes:

| Key type | Scope | Used for |
|---|---|---|
| **AI API keys** | Gateway (inference) | Calling the OpenAI-compatible API |
| **Dashboard API keys** | Dashboard REST API | Programmatic access to all dashboard operations, MCP server |

Both are managed in the dashboard. AI API keys can be scoped to specific applications. Dashboard API keys work on the REST API and the MCP server only. The sign-in and account endpoints refuse them, so a key cannot reach sessions, passkeys or passwords.

## Session Configuration

- Session expiration: 30 days.
- Automatic refresh: when the session is older than 1 day.
- Cookie cache: 5 minutes (reduces database lookups on rapid requests).

## RBAC (Role-Based Access Control)

Users are assigned a role per organization. Roles control access to seven resource types: API keys, API calls, API call responses (labeling), model deployments, models, applications, and the audit log.

| Role | Access | Notes |
|---|---|---|
| **owner** | Full access to all resources and organization settings | Can transfer ownership, delete the organization |
| **admin** | Full access to all resources, admin-level org settings | Cannot delete the organization |
| **member** | Full access to all resources except the audit log | Cannot manage organization settings, cannot read the audit log, can change and delete only the AI API keys they created |
| **labeler** | Read calls, full labeling access, read models and applications | Designed for data annotators |
| **viewer** | Read-only access to calls, deployments, models, responses, applications | No write access |
| **pending** | No resource access | Placeholder for users awaiting role assignment |

The `member`, `labeler`, and `viewer` roles require the `all-roles` license feature. Without it, only `owner`, `admin`, and `pending` are available.

Permissions are enforced server-side via oRPC middleware and reflected client-side for UI gating.
