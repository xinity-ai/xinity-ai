# Xinity AI: Security & Architecture Whitepaper

**Version:** 1.1.0
**Date:** March 2026
**Status:** Draft, pending legal review

---

## 1. Executive Summary

Xinity AI is a self-hostable AI orchestration platform designed for organizations with strict data residency, sovereignty, and security requirements. The entire stack (inference, API routing, model management, and the management dashboard) executes within the customer's own infrastructure. No inference data, prompts, or model outputs are ever transmitted to Xinity.

This document describes the architecture, data flows, and security properties relevant to enterprise procurement and security review.

---

## 2. Architecture Overview

Xinity AI consists of four services that the customer installs and operates on their own hardware, plus an operator CLI:

| Service | Role |
|---|---|
| **Gateway** | OpenAI-compatible API endpoint: routes and load-balances inference requests to inference nodes |
| **Dashboard** | Web-based management UI and REST/RPC API: handles users, organizations, model deployments, API keys, and call data |
| **Tether** | SSE bridge between the database and the daemon fleet: streams desired state, collects status reports, and tracks node liveness |
| **Daemon** | Runs on each inference node: manages model installation and lifecycle via Ollama and vLLM |

The **Xinity CLI** is an operator tool for installing, configuring, and managing these services on Linux hosts.

The gateway, dashboard, and tether coordinate through a shared PostgreSQL database that the customer hosts. Daemons do not connect to the database. They communicate exclusively with the tether via authenticated SSE. There is no external coordination endpoint. The Gateway keeps ephemeral state (authentication caching, load balancer coordination) in its own process memory, or in Redis when one is configured so that several gateways share it. PostgreSQL and, where used, Redis are customer-managed.

An optional S3-compatible object store can be configured for multimodal image storage. This is also customer-managed; no images are transmitted to Xinity.

---

## 3. Data Flows and Boundaries

### 3.1 No telemetry or callbacks to Xinity

Xinity does not receive any telemetry, usage metrics, error reports, or operational data from customer installations. Prometheus metrics (exposed at `/metrics`) and structured logs (Pino) are available within the customer's environment for their own observability stack. These are not transmitted to Xinity.

By default, the Gateway, Dashboard, and Daemon resolve model catalog metadata (`INFOSERVER_URL`) against Xinity's hosted Info Server (`https://sysinfo.xinity.ai`). This is a read-only metadata lookup (model definitions and capabilities), not telemetry: no inference data, prompts, or customer information is sent as part of it. Customers who want zero contact with Xinity infrastructure can self-host the Info Server and point `INFOSERVER_URL` at their own instance (see Section 3.3).

### 3.2 License validation

Enterprise license keys are validated entirely offline using Ed25519 cryptographic signature verification. The public key is embedded in the Dashboard binary at build time. License validation never makes a network request to Xinity servers. Air-gapped deployments are fully supported.

### 3.3 Infrastructure integrations

Xinity AI is a software platform, not a managed service. All infrastructure components are supplied, configured, and hosted by the customer. Xinity makes no assumption about the geographic location or hosting environment of any of these components. The customer is solely responsible for their data residency and security posture.

| Component | Role | Notes |
|---|---|---|
| **PostgreSQL** | Shared coordination database; stores call logs, users, deployments, API keys | Customer-managed; location determined by customer |
| **Redis** | Optional store for ephemeral gateway state: auth cache, load balancer counters, responses store | Customer-managed. Without it the gateway holds this state in process memory |
| **Ollama / vLLM** | Local inference drivers | Run on customer-managed inference nodes; model weights and inference data do not leave those nodes |
| **S3-compatible object store** | Optional store for multimodal image data | Customer-managed; not configured by default |
| **Info Server** | Model catalog metadata (model names, capabilities, driver identifiers) | Defaults to Xinity's hosted instance (`sysinfo.xinity.ai`); metadata lookup only, no inference data. Can be self-hosted (see 3.1 above) |

### 3.4 Inference data plane

In the default configuration, all inference traffic flows within the customer's infrastructure:

```
Application → Gateway (customer-hosted) → Ollama / vLLM (customer-hosted)
```

After each request completes, the Gateway logs call data, including input messages and output, to the `apiCall` table in the customer's PostgreSQL database. This data is stored on customer infrastructure and is accessible only to authorized users of that installation.

### 3.5 Image data (multimodal)

When object storage is configured, images submitted in multimodal requests are uploaded to the customer's own endpoint and referenced by SHA-256 hash in the call log. Inference nodes always receive full data URIs. No image data is transmitted to Xinity.

### 3.6 Optional web search and web fetch tools (Responses API)

When the Responses API is used with tools enabled, the following optional capabilities may cause data to leave the customer's internal network perimeter:

**Web search (`web_search` tool):** If `WEB_SEARCH_PROVIDER` and `WEB_SEARCH_CREDENTIAL` are configured, the Gateway sends search queries to the configured search backend. Supported providers include SearXNG, Google, Bing, Brave, Tavily, Serper, Keenable, and Parallel. Depending on the provider:
- Self-hosted SearXNG: queries stay within the customer's network until SearXNG forwards them to external search providers, which is inherent to how web search functions.
- Third-party providers (Google, Bing, Brave, Tavily, Serper, Keenable): queries are sent to that provider's API directly. Keenable logs search requests under its default data policy, with or without a key; only an Enterprise zero-data-retention agreement differs (https://docs.keenable.ai/data-privacy).
- Parallel receives search queries at its hosted MCP endpoint without an API key. The gateway sends its product name and version for aggregate usage measurement. The integration does not send chat history or user identifiers.

Search queries submitted by the LLM may contain content derived from the original inference request. The customer is responsible for the configuration and data handling of their search provider.

**Web fetch (`web_fetch` tool):** If enabled, the Gateway fetches content from arbitrary URLs provided by the LLM during inference. HTTP requests to those URLs originate from the Gateway's host.

Both tools are entirely optional. They are only active when `WEB_SEARCH_PROVIDER` is configured and the Responses API endpoint is used with tools enabled. Neither is required for core chat completion, embeddings, or reranking functionality.

---

## 4. Security Controls

### 4.1 Authentication and access control

The Dashboard uses Better Auth with support for:

- Username/password with TOTP two-factor authentication
- Passkeys (WebAuthn / FIDO2)
- SSO via OIDC (enterprise tier)
- API key authentication for programmatic access

Six roles control access to resources: **owner**, **admin**, **member**, **labeler**, **viewer**, and **pending**. The `member`, `labeler`, and `viewer` roles require the `all-roles` license feature; without it, only `owner`, `admin`, and `pending` are available. Permissions are enforced server-side on every API call.

### 4.2 API key security

Gateway API keys are stored as argon2id hashes. A 25-character specifier prefix allows fast lookup without exposing the full key. Keys are verified against the hash on every request.

### 4.3 Binary integrity and supply chain

All release binaries are distributed with SHA-256 checksums (`SHASUMS256.txt`). The checksum list and all container images are signed with Sigstore keyless signing by the release workflow, so a signature proves a file was built by that workflow, and every signature is recorded in Sigstore's public transparency log. The Xinity CLI verifies the signature of the checksum list and the SHA-256 hash of every binary it downloads before installation, and refuses files that fail either check. Secrets in systemd service configurations are stored in mode-600 credential files using systemd's `LoadCredential`, separate from non-secret environment variables.

### 4.4 Persistent call logging

Inference request and response data is logged to PostgreSQL within the customer's infrastructure. The customer controls retention, access, and deletion of this data. No prompt data is written to disk on inference nodes themselves; Ollama and vLLM serve requests in memory. The call log in PostgreSQL is the authoritative record.

---

## 5. Deployment Models

| Mode | Description |
|---|---|
| **On-premises** | All services run on customer-managed hardware within the corporate network |
| **Private VPC** | Services deployed in a customer-controlled cloud environment (no Xinity involvement) |
| **Air-gapped** | Fully supported; license validation, binary distribution, and model catalog can all operate without internet access |
| **NixOS** | Native NixOS module provided for declarative, reproducible deployments via flake |

---

## 6. What Xinity Does Not Have Access To

To be explicit:

- Xinity does not have access to inference requests or responses
- Xinity does not have access to the customer's database, Redis, or object store
- Xinity does not receive telemetry or operational metrics from deployed instances
- Xinity does not have remote access to customer infrastructure
- Xinity does not act as a sub-processor for customer data in any way

The customer is the sole operator of the infrastructure on which Xinity AI runs.

---

*This document is a draft provided for informational purposes during procurement and security review. It should be reviewed alongside the Data Processing Agreement and the technical architecture documentation in the Xinity AI repository.*
