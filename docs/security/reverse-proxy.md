# Running xinity behind a reverse proxy

The gateway speaks plain HTTP (or HTTPS, see [TLS](./tls.md)) and is designed to sit behind a reverse proxy that terminates TLS. Inference nodes on other machines can reach the tether through the same proxy. This page covers what that proxy has to be configured to do.

Configurations for both nginx and Caddy live in [`deployment/reverse-proxy/`](../../deployment/reverse-proxy/). The Docker Compose deployment mounts the Caddyfile from there directly, and on NixOS the `allinone` module configures Caddy for you.

## Defaults that break the gateway

Four common proxy defaults break features rather than degrade them. If you take nothing else from this page, take these.

**Response buffering breaks streaming.** Every `"stream": true` completion is served as `text/event-stream`. A proxy that buffers proxied responses holds the tokens until the generation finishes, so clients see nothing and then everything. nginx buffers by default; set `proxy_buffering off`.

**A 1 MB body limit rejects images and audio.** Multimodal requests carry images inline as base64 data URLs, and `/v1/audio/transcriptions` takes a multipart upload. The gateway accepts images and audio up to `MAX_MEDIA_SIZE_MB` (default 40 MB), which base64 encoding grows by a third, and it allows 8 MB on top for the rest of the request. nginx defaults `client_max_body_size` to 1 MB; allow at least 64 MB at the default. If you raise `MAX_MEDIA_SIZE_MB`, raise the proxy limit to about a third more than it plus 8 MB.

**A 60 second read timeout truncates long non-streaming generations.** Reasoning and deep-research requests legitimately run for minutes. A streamed response is safe behind any read timeout above 15 seconds, because the gateway sends a keepalive comment whenever the backend has been quiet that long. A non-streaming request sends nothing until it is done, so set the proxy's read timeout just above `BACKEND_TIMEOUT_MS` (default 300s), which lets the gateway produce the error rather than the proxy cutting the connection.

**Dropping the upgrade headers breaks realtime transcription.** `/v1/realtime` is a WebSocket, so the proxy has to forward `Upgrade` and `Connection` on that path. nginx forwards neither unless told, and the `Connection ""` that keeps its upstream pool reusable clears it as well, so the nginx template gives `/v1/realtime` a location of its own. A session stays open between turns while the speaker pauses, so its read timeout is longer too. Caddy forwards upgrades without configuration.

## Forwarded headers

Set `X-Forwarded-For` and `X-Forwarded-Proto` on every proxied request.

### Dashboard: trusting forwarded headers

The dashboard uses the client IP for audit log entries, session records, and auth rate limiting. All three read the same address, resolved once per request by the HTTP adapter. By default that is the raw TCP peer address, which behind a proxy is the proxy itself. To resolve the real client IP, set two environment variables on the dashboard:

| Variable | Purpose | Example |
|---|---|---|
| `HTTP_IP_HEADER` | Header containing the client IP | `x-forwarded-for` or `x-real-ip` |
| `HTTP_XFF_DEPTH` | Trusted proxy hops (counted from the right of the header value) | `1` for a single proxy, `2` for two chained proxies |

A third, `HTTP_TRUSTED_PROXIES`, is optional: listing addresses or CIDR ranges (`10.0.0.0/8`, or `10.0.0.4,10.0.0.5`) restricts the header to connections coming from them, and anything else is read from its socket address. Left unset, the header is read from whatever sends it, which is what you want when the proxy is the only route in.

In `xinity configure dashboard`, these appear under advanced/expert settings. With Docker Compose, `setup.sh` sets `HTTP_IP_HEADER` when you configure the `caddy` profile. Without it every request arrives from the Caddy container, so all clients share one sign-in rate limit and a single client can lock everyone out.

Only trust forwarded headers when a proxy you control is the sole path to the dashboard. `X-Forwarded-For` is client-settable: a dashboard reachable directly will believe whatever it is told.

## Do not expose /metrics

`/metrics` serves Prometheus exposition. It is password protected only when `METRICS_AUTH` is set on the gateway, and is **fully public when that variable is unset**. The same holds for the infoserver. The bundled Caddy configurations deny it on both subdomains. Behind your own proxy, deny it there and scrape it over your internal network:

```nginx
location = /metrics {
    deny all;
}
```

## The tether

Each inference node holds one long-lived event stream to the tether and reports its state over the same host. Route only `/api/` to it. `/health` reports whether the tether reaches its database, and `/metrics` belongs to the scrape path, so neither should be public.

- **Do not buffer.** The stream carries desired-state pushes and keepalives as they happen. With nginx, set `proxy_buffering off`.
- **Keep the read timeout above the keepalive interval.** The tether writes at least every `KEEPALIVE_INTERVAL_MS` (default 15s), and a node reconnects after three missed keepalives. A shorter proxy timeout cuts healthy streams.
- **Let reloads drain.** Caddy and nginx both let open streams finish when their config reloads. With nginx, a `worker_shutdown_timeout` ends them early and every node reconnects at once.
- **Avoid Caddy 2.11.6.** It cuts these streams 60 seconds after they open ([caddyserver/caddy#8103](https://github.com/caddyserver/caddy/issues/8103)), so every node reconnects once a minute. 2.11.4 and 2.11.7 are not affected.

The tether does not read the client IP, so it needs no forwarded headers.

## Rate limiting

Rate limiting belongs at the edge, where a flood can be dropped before it costs the application anything. The nginx template configures per-IP request and connection limits with `limit_req` / `limit_conn`.

Two caveats worth knowing before you rely on it:

- **Caddy cannot rate limit out of the box.** The `rate_limit` directive comes from a third-party plugin and needs a custom build via `xcaddy`. Stock Caddy, including the binary used by the Docker and NixOS deployments, has no equivalent.
- **Per-IP limits are weak against IPv6.** A single client typically holds an entire /64 and can rotate addresses within it for free. nginx cannot truncate `$binary_remote_addr` to a prefix, so per-IP buckets are noise reduction, not a guarantee.

Because of both, the gateway does not depend on the proxy for this. It caps how many uncached API-key verifications may run concurrently and sheds the excess with `503` plus `Retry-After`, so a flood of unrecognised keys cannot occupy the database connection pool no matter how it is distributed or what sits in front. Edge rate limiting reduces the load that reaches that cap; it does not replace it.

Tune the limits to your traffic. A single client can legitimately hold several concurrent streams, so a burst allowance that is too tight is indistinguishable from an outage.
