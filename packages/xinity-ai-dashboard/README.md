# xinity-ai-dashboard

SvelteKit admin dashboard for Xinity AI. Built with Vite + Bun, Tailwind CSS, and a small set of UI and server utilities.

## Requirements

- Bun >= 1.3
- Local dependencies running via `docker compose up -d` at repo root
- `.env` configured in this directory (see `example.env`)

## Stack overview

- SvelteKit app with Bun adapter (`packages/xinity-ai-dashboard/vite.config.ts`)
- Vite dev/build pipeline (`packages/xinity-ai-dashboard/vite.config.ts`)
- Tailwind CSS via the Vite plugin and `src/app.css`
- shadcn-svelte component registry configuration (`packages/xinity-ai-dashboard/components.json`)
- ORPC client/server utilities (`src/lib/orpc`)
- Auth helpers built on better-auth (`src/lib/auth.ts`, `src/lib/server/auth-server.ts`)
- Email support via nodemailer + Svelte templates (`src/lib/server/notifications/email.ts`)
- Metrics via `common-env` metric primitives (`src/lib/server/metrics.ts`)

## Development

```bash
bun run dev
```

## Build and preview

```bash
bun run build
bun run preview
```

## shadcn-svelte components

This repo uses shadcn-svelte for UI components. To add new components:

```bash
bun x shadcn-svelte@latest add button dropdown-menu
```

Docs and component list: https://shadcn-svelte.com/

## Project structure

- `src/routes`: SvelteKit routes, layouts, and endpoints
- `src/lib/components`: UI components (including shadcn-svelte generated ones)
- `src/lib/server`: server-only modules (auth, email, metrics, logging)
- `src/lib/orpc`: ORPC client/server configuration
- `src/lib/state`: shared stores and state helpers
- `src/lib/assets`: local assets imported by the app
- `src/params`: custom route param matchers
- `static`: static assets served as-is

## MCP Server

The dashboard exposes a [Model Context Protocol](https://modelcontextprotocol.io) endpoint at `/mcp`, enabling AI assistants to manage resources through natural language. It is enabled by default and can be disabled with `MCP_ENABLED=false`.

Configure your MCP client to connect:

```json
{
  "mcpServers": {
    "xinity-ai": {
      "url": "https://your-dashboard/mcp",
      "headers": { "Authorization": "Bearer sk_..." }
    }
  }
}
```

See the in-app documentation at `/docs/access-methods` for detailed setup instructions per client (Claude Desktop, Cursor, Windsurf, Claude Code CLI). For implementation details, see the [MCP developer guide](docs/mcp.md).

## Configuration

<!-- [sync:config] - generated from the config declaration, do not edit -->

### HTTP server

Where it listens.

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address (use 0.0.0.0 to listen on all interfaces). |
| `HTTP_PORT` | `4030` | TCP port the server listens on. |
| `IDLE_TIMEOUT` | `30` | Seconds a connection may go without traffic before it is closed (Bun allows at most 255). |
| `UNIX_SOCKET` | (unset) | Unix socket path (overrides HOST and HTTP_PORT when set). |

### Database

| Variable | Default | Description |
|---|---|---|
| `DB_CONNECTION_URL` | (required) | PostgreSQL connection string (e.g. postgresql://user:pass@host:5432/dbname). Secret. |
| `DB_MAX_CONNECTIONS` | `10` | Maximum PostgreSQL connection pool size. |

### Authentication

Who can sign in, and who is allowed to create an organization.

| Variable | Default | Description |
|---|---|---|
| `BETTER_AUTH_SECRET` | (required) | Better Auth secret key, generate with: openssl rand -base64 32. Secret. |
| `SIGNUP_ENABLED` | `true` | Enable user signup. Can be set to `@dynamic` to take its value from the dashboard. |
| `INTERNAL_SIGNIN_ENABLED` | `true` | Allow sign-in with an account held by this instance (email and password, or passkey). When off, users sign in through SSO only. Can be set to `@dynamic` to take its value from the dashboard. |
| `MULTI_TENANT_MODE` | `false` | Allow any authenticated user to create organizations. |
| `INSTANCE_ADMIN_EMAILS` | (empty) | Emails of users who get instance-wide admin privileges (can manage all orgs). |
| `SIGN_IN_RATE_LIMIT` | `3` | Sign-in requests one client address may make to the same endpoint within 10 seconds (password, two-factor code, passkey, SSO). |

### Outbound mail

Used for invitations, password resets and notifications. Disabled when unset.

Off unless `MAIL_URL` is set.

| Variable | Default | Description |
|---|---|---|
| `MAIL_URL` | (required) | SMTP mail server URL (e.g. smtp://user:pass@mail.example.com:587). Secret. |
| `MAIL_FROM` | (required) | Email sender address (e.g. noreply@mydomain.com). |

### Model catalog

| Variable | Default | Description |
|---|---|---|
| `INFOSERVER_URL` | `https://sysinfo.xinity.ai` | Infoserver URL (default hosted: https://sysinfo.xinity.ai, or your self-hosted instance). |
| `INFOSERVER_CACHE_TTL_MS` | `600000` | How long the local catalog snapshot is trusted before a conditional re-fetch (ms). A refresh costs one 304 when nothing changed, so the ceiling on how stale a new entry can be is what this trades against. |

### Compute

Model deployment across inference nodes, and what the Compute page shows.

| Variable | Default | Description |
|---|---|---|
| `COMPUTE_MANAGEMENT_ENABLED` | `true` | Enable compute management. |
| `DEPLOYMENT_STRATEGY` | `balanced` | Node selection strategy for new model installations. 'first-fit' picks the first node that fits (deterministic). 'balanced' picks the node with the most absolute free VRAM (spread for HA). 'bin-pack' picks the tightest fit (consolidate so idle nodes stay drainable). 'proportional' picks the node with the lowest percent utilization (fair spread across heterogeneous nodes). One of `first-fit`, `balanced`, `bin-pack`, `proportional`. Can be set to `@dynamic` to take its value from the dashboard. |
| `PROMETHEUS_URL` | (unset) | Prometheus server URL for live GPU metrics overlay on the Compute page (e.g. http://prometheus:9090). Enables utilization rings and energy readouts on compute nodes. Can be set to `@dynamic` to take its value from the dashboard. |

### Audit event export

Mirrors audit events to one SIEM sink. The URL scheme picks the transport: http(s) pushes to Loki, udp, tcp or tls sends RFC 5424 syslog. Settings for the other transport are ignored. Requires a license with the audit-log feature.

Off unless `AUDIT_SINK_URL` is set.

| Variable | Default | Description |
|---|---|---|
| `AUDIT_SINK_URL` | (required) | Sink audit events are mirrored to. http(s):// is a Loki base URL (e.g. http://localhost:6122), udp://, tcp:// or tls:// is a syslog collector (e.g. tls://collector.example.com:6514). |
| `AUDIT_SINK_AUTH` | (unset) | Loki only. Basic auth as user:pass, for an authenticated Loki endpoint. Secret. |
| `AUDIT_SINK_TENANT` | (unset) | Loki only. Tenant id sent as X-Scope-OrgID, for multi-tenant Loki or Grafana Cloud. |
| `AUDIT_SINK_SYSLOG_FACILITY` | `local0` | Syslog only. Facility the messages are sent under, which is what collectors route on. 'audit' is the RFC 5424 log-audit facility, local0 to local7 are the site-specific ones. One of `kern`, `user`, `mail`, `daemon`, `auth`, `syslog`, `lpr`, `news`, `uucp`, `cron`, `authpriv`, `ftp`, `ntp`, `audit`, `alert`, `clock`, `local0`, `local1`, `local2`, `local3`, `local4`, `local5`, `local6`, `local7`. |
| `AUDIT_SINK_SYSLOG_FRAMING` | `octet-counting` | Syslog only. How messages are delimited on tcp and tls. 'octet-counting' is RFC 6587, which rsyslog and syslog-ng expect. 'lf' is newline-delimited, for collectors that only accept that. Ignored on udp. One of `octet-counting`, `lf`. |
| `AUDIT_SINK_SYSLOG_APP_NAME` | `xinity-audit` | Syslog only. APP-NAME field of the messages. Give each instance its own name when several feed one collector. |
| `AUDIT_SINK_SYSLOG_CA` | (unset) | Syslog only. PEM certificate authority the tls:// collector is verified against. Only needed when the collector uses a private CA. |

### Metrics endpoint

| Variable | Default | Description |
|---|---|---|
| `METRICS_AUTH` | (required) | Basic auth for the /metrics endpoint and the /health detail view (format: user:pass, comma-separated for multiple). Secret. |

### Object storage

Any S3-compatible endpoint for conversation media. Without it the database carries the bytes itself.

Off unless all of `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` are set.

| Variable | Default | Description |
|---|---|---|
| `S3_ENDPOINT` | (required) | S3-compatible endpoint URL. |
| `S3_ACCESS_KEY_ID` | (required) | S3 access key ID. Secret. |
| `S3_SECRET_ACCESS_KEY` | (required) | S3 secret access key. Secret. |
| `S3_BUCKET` | `xinity-media` | S3 bucket for media objects. |
| `S3_REGION` | `us-east-1` | S3 region. Endpoints that are not AWS usually ignore it, and 'us-east-1' is the conventional value. |

### TLS

Opt-in HTTPS. See https://github.com/xinity-ai/xinity-ai/blob/main/docs/security/tls.md

Off unless all of `XINITY_TLS_CERT`, `XINITY_TLS_KEY` are set.

| Variable | Default | Description |
|---|---|---|
| `XINITY_TLS_CERT` | (required) | PEM-encoded TLS certificate. Secret. |
| `XINITY_TLS_KEY` | (required) | PEM-encoded TLS private key. Secret. |

### Reverse proxy

Only needed when something sits in front of this service.

| Variable | Default | Description |
|---|---|---|
| `HTTP_IP_HEADER` | (unset) | Header the client IP is forwarded in (e.g. x-forwarded-for). Without it, requests all appear to come from the proxy. |
| `HTTP_XFF_DEPTH` | `1` | Number of proxies in front. Anything further left in the header is client-supplied and forgeable. |
| `HTTP_TRUSTED_PROXIES` | (empty) | Restricts the forwarding header to these addresses or CIDR ranges (e.g. 10.0.0.0/8). Empty accepts it from any source, which is what a proxy-only route needs. |

### Logging

| Variable | Default | Description |
|---|---|---|
| `LOG_LEVEL` | `debug` | Log level. One of `fatal`, `error`, `warn`, `info`, `debug`, `trace`. |
| `LOG_DIR` | (unset) | Log file directory (enables file logging). |

### Egress

Which destinations outside the instance requests may be sent to.

| Variable | Default | Description |
|---|---|---|
| `EGRESS_POLICY` | `allowlist` | Where requests may leave the instance for: off (nowhere), allowlist (only the origins in EGRESS_ALLOWED_ORIGINS) or any (anywhere). One of `off`, `allowlist`, `any`. Can be set to `@dynamic` to take its value from the dashboard. |
| `EGRESS_ALLOWED_ORIGINS` | (empty) | Comma-separated origins (scheme, host and port) requests may leave the instance for while EGRESS_POLICY is allowlist. Can be set to `@dynamic` to take its value from the dashboard. |

### Other

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | (required) | Node environment. One of `production`, `development`, `test`. |
| `APP_NAME` | `Xinity Admin` | Application display name. |
| `ORIGIN` | `http://localhost:4030` | Public origin URL browsers reach this dashboard at, no trailing slash (e.g. https://xinity.mydomain.com). The default only suits local development. |
| `TRUSTED_ORIGINS` | (empty) | Additional trusted origins for CSRF validation behind reverse proxies. |
| `GATEWAY_URL` | `http://localhost:4010` | Gateway base URL shown to users in docs and code examples (e.g. https://api.example.com). Must NOT include the /v1 path segment - that is appended where needed. A trailing slash is stripped. |
| `GATEWAY_URL_INTERNAL` | (unset) | Gateway base URL as reached from the dashboard itself, where that differs from GATEWAY_URL (e.g. inside a container). Defaults to GATEWAY_URL. |
| `LICENSE_KEY` | (unset) | License key for unlocking paid features (Ed25519-signed token). Secret. Can be set to `@dynamic` to take its value from the dashboard. |
| `MCP_ENABLED` | `true` | Enable the /mcp Model Context Protocol endpoint. Can be set to `@dynamic` to take its value from the dashboard. |
| `NOTIFICATIONS_ENABLED` | `true` | Enable the notification scheduler (deployment status, node health, capacity warnings, weekly reports). Can be set to `@dynamic` to take its value from the dashboard. |
| `XINITY_SECRET_KEY` | (required) | 32 bytes of base64 (openssl rand -base64 32) encrypting dashboard-managed secrets at rest. The same value on every host that sets or reads one. Secret. |
| `XINITY_SECRET_KEY_PREVIOUS` | (unset) | The key XINITY_SECRET_KEY replaced, accepted for decryption only. Set during a rotation, removed once every value has been re-sealed. Secret. |

<!-- [/sync:config] -->

Every variable supports the `_FILE` suffix convention (e.g. `DB_CONNECTION_URL_FILE`) for reading the value from a file.

## Testing

```bash
bun run test            # all dashboard tests
bun run test:api        # API tests only
bun run test:headed     # browser tests with visible browser
bun run test:setup      # run test setup (user/org creation) standalone
```

The dashboard tests require a running application and its dependencies. Before running tests locally:

1. Start local dependencies from the repo root:
   ```bash
   docker compose up -d
   cd packages/common-db && bun run migrate
   ```

2. Start the infoserver:
   ```bash
   cd packages/xinity-infoserver && bun run dev
   ```

3. Build and run the dashboard:
   ```bash
   cd packages/xinity-ai-dashboard
   cp example.env .env    # if not already configured
   bun run build
   bun run preview
   ```

The tests expect the dashboard at `http://localhost:5173`. On first run, the test setup automatically creates test users and organizations via the API.

## License

This package is licensed under the **Elastic License 2.0 (ELv2)**, which differs from the Apache 2.0 license used by the rest of the monorepo. See the [LICENSE](./LICENSE) file in this directory for the full terms.

## Notes

- Mailhog UI runs at `http://localhost:8025` when the dev Docker stack is up.
- `INFOSERVER_URL` points at `http://localhost:8090` for a locally-run infoserver (default in `example.env`).
