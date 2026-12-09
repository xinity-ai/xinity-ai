# CRA cybersecurity risk assessment

The cybersecurity risk assessment of Xinity AI under Art. 13(2) of the EU Cyber Resilience Act (Regulation (EU) 2024/2847). It is part of the technical documentation (Annex VII) and is updated whenever the product or its risks change.

Related documents:

- [CRA product classification](cra-product-classification.md): what the product is, what belongs to it, and why it is in the default class
- [Vulnerability handling](../security/vulnerability-handling.md): the process covering Annex I Part II
- [Architecture](../architecture.md): components and how they connect
- [Security whitepaper](security-whitepaper.md): data flows and security controls

## Intended purpose and environment

Xinity AI is a platform for running AI on the customer's own infrastructure, with a focus on orchestration, auditability and monitoring. It is generic. Customers decide what they use the models for.

The customer installs and operates every component on infrastructure they control. Xinity has no access to customer installations and receives no data from them.

The intended network setup:

| Component | Exposure |
|---|---|
| Gateway | May face the internet, behind a reverse proxy |
| Dashboard | May face the internet, behind a reverse proxy |
| Tether, daemons, infoserver | Internal network |
| PostgreSQL, Redis, object store | Internal network, operated by the customer |
| Inference engines (vLLM, Ollama) | Bound to `127.0.0.1` on their node, reached only through the daemon |

The network between the internal components is the operator's responsibility. Encryption between them is available and recommended for any network the operator does not fully trust (see [TLS](../security/tls.md)).

## Actors and trust

| Actor | Trust | Limited by |
|---|---|---|
| Server operators and instance admins | Trusted | Their actions in the dashboard are recorded in the audit trail. The product does not try to stop them. |
| Organization owners and admins | Trusted within their organization | Role permissions, organization boundaries, audit trail |
| Members, labelers, viewers | Partly trusted | Role permissions enforced on the server for every call |
| Holders of gateway API keys | Partly trusted | Key scope (organization, application), argon2id key hashes |
| Holders of dashboard API keys | As trusted as the user who created the key | The creating user's role. The MCP endpoint excludes credential management, SSO configuration, organization deletion and instance administration. |
| Anyone on the internet | Untrusted | Authentication on every endpoint that serves data, reverse proxy |
| Model catalog | Trusted by the installation that points at it | See [Accepted risks](#accepted-risks) |
| Third-party engines and model weights | Trusted by the operator who deploys them | See [Accepted risks](#accepted-risks) |

## Assets

- Prompts, responses and images sent through the gateway, and the call logs stored from them
- User accounts, sessions, passkeys, TOTP secrets and SSO configuration
- Gateway and dashboard API keys
- Service secrets: the tether secret, per-node daemon tokens and node keys, database credentials, TLS keys
- The inference nodes and their GPUs, which run code chosen through deployments
- Availability of the inference service
- The integrity of the audit trail
- The integrity of Xinity releases (binaries, images, install scripts)

## Threats and measures

| Threat | Measures |
|---|---|
| Unauthorised access to the dashboard | Passwords with optional TOTP, passkeys, SSO with DNS domain verification, an SSO-only mode, auth rate limiting, 30-day sessions. Signup is open by default, but a self-registered account has no access to any organization until it is invited, unless the instance runs in multi-tenant mode. |
| Privilege escalation within an organization | Six roles, checked on the server for every API call. Organization boundaries on all data. |
| Stolen or guessed gateway API keys | Keys stored as argon2id hashes and looked up by a prefix. A concurrency cap on uncached key verifications sheds floods with `503`. Revoked keys stop working within the 2-minute cache lifetime. |
| Abuse of the gateway's web fetch tool to reach internal systems (SSRF) | Off unless configured. Target addresses are resolved and checked against private, loopback, link-local and cloud metadata ranges, and the connection is pinned to the checked address. |
| A rogue or spoofed inference node | Daemons authenticate to the tether with the shared tether secret and sign their messages with a per-node Ed25519 key, pinned at first registration. A node cannot speak for another node. |
| Forged inference requests to a daemon | The gateway signs every request with the node's token, in a way that cannot be replayed. Engines are reachable only through the daemon. |
| Eavesdropping between services | TLS between gateway, tether and daemons is available. See [Accepted risks](#accepted-risks). |
| Exposure of service secrets on a host | Secrets are kept apart from the rest of the configuration in mode-600 files loaded through systemd credentials. Services installed by the CLI or the NixOS modules run under systemd hardening (`NoNewPrivileges`, `ProtectSystem=strict`) as unprivileged users: dynamic users with the CLI, one system user per service with NixOS. |
| Exposure of call logs | Logging of prompts and responses follows the request's `store` field or the API key's setting. Call data is visible only to roles with access to calls. It stays in the customer's database and object store. |
| Exposure of monitoring data | `/metrics` and the detailed `/health` view require basic auth when configured. |
| Tampered releases | Checksums and container images are signed with Sigstore by the release workflow, with SLSA provenance and an SBOM per release. The CLI verifies signature and checksum before installing and refuses files that fail. See [Verifying releases](../security/release-verification.md). |
| Untraceable actions | An append-only audit trail of security-relevant actions, including failures, with optional forwarding to Loki or syslog and a way to verify that the forwarded copy is complete. |
| Overload of the inference service | Load balancing across nodes, health-based routing that skips unavailable nodes, edge rate limiting through the reverse proxy templates. |

## Essential requirements (Annex I Part I)

| Requirement | How it is met |
|---|---|
| (2)(a) No known exploitable vulnerabilities at release | Dependencies are listed in the SBOM of every release. `bun audit` checks all dependencies on main three times a week, and findings are fixed. An advisory is ignored only when no fix exists and Xinity cannot reach the affected code, with the reason recorded in the workflow. Release images contain only the compiled binaries on a pinned distroless base, which adds glibc and a few data packages. Reported vulnerabilities are handled as described in [Vulnerability handling](../security/vulnerability-handling.md). |
| (2)(b) Secure by default configuration | Engines bound to localhost, signed service-to-service requests, node identity pinning, server-side role checks, hardened systemd units. A setting that would weaken this, such as a TLS certificate without its key, makes the service refuse to start. |
| (2)(c) Security updates | Fixes ship in releases. The dashboard shows when a newer release exists. Updates are started by the operator through the CLI, Docker Compose or NixOS. Automatic updates are not applicable: operators of on-premises infrastructure decide when software on it changes. |
| (2)(d) Protection from unauthorised access | Authentication methods, roles and API keys as listed under [Threats and measures](#threats-and-measures). Failed actions are recorded in the audit trail. |
| (2)(e) Confidentiality | TLS available on every service. Secrets kept in protected files. Call logging under the control of the request and API key. No data sent to Xinity. |
| (2)(f) Integrity | Signed requests between services, node keys, signed releases. Configuration changes in the dashboard are recorded in the audit trail. |
| (2)(g) Data minimisation | Prompts and responses are stored only when the request or API key allows it. Without object storage, images are stripped from call logs. |
| (2)(h) Availability | Several nodes per model, health-based routing, liveness tracking, a cap on concurrent key verifications. |
| (2)(i) Minimise impact on other systems | Engines listen only on localhost. Web fetch cannot reach internal addresses. |
| (2)(j) Limit attack surface | Only gateway and dashboard are meant to face the internet. The MCP endpoint and the web tools can be turned off. |
| (2)(k) Reduce the impact of incidents | Organization boundaries, role limits, revocable API keys, per-node identities that can be removed individually. |
| (2)(l) Record and monitor security-relevant activity | Audit trail with external forwarding, Prometheus metrics, health endpoints. Users can opt out of call logging per request or API key. |
| (2)(m) Remove data and settings | All data lives in storage the customer operates (database, object store, node state directories) and can be removed there. Users, API keys and organizations can be deleted in the dashboard. `xinity rm` removes an installed component with its configuration. |

## Accepted risks

**Unencrypted traffic between services by default.** Gateway, tether and daemons talk over plain HTTP unless TLS is configured. Requests are signed, so they cannot be forged or replayed, but they can be read on the network. The network between internal components is the operator's responsibility, and TLS is available and recommended for any network they do not fully trust.

**Trust in the model catalog.** Installations use the hosted catalog at `sysinfo.xinity.ai` unless they run their own. The catalog decides, among other things, which models vLLM starts with remote code enabled. Whoever controls the catalog an installation points at can therefore influence what runs on its nodes. Operators who do not want to trust the hosted catalog run their own infoserver.

**Trusted operators.** Server operators and instance admins can change any part of the installation. The product records their dashboard actions in the audit trail but does not prevent them.

**Third-party engines and model weights.** vLLM, Ollama, their container images and the model weights are third-party software that the operator chooses to deploy. Their vulnerabilities are reported to their maintainers (Art. 13(6)).

**Data leaving the network through web tools.** When the operator configures web search or web fetch, queries derived from prompts go to the configured provider or to the fetched sites. Both are off unless configured.

## Review

Review this assessment:

- when a component, interface or default changes in a way that affects one of the threats above
- after every vulnerability or incident handled under [Vulnerability handling](../security/vulnerability-handling.md)
- when the [product classification](cra-product-classification.md) is revisited
