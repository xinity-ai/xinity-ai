# Monitoring

The gateway, dashboard, tether, daemon, and infoserver expose Prometheus metrics. Pre-built Grafana dashboards are included for visualization. Service discovery lets Prometheus find daemon nodes automatically.

For deployment-specific monitoring setup, see the [Docker deployment guide](../../deployment/docker/README.md) or the [NixOS deployment guide](../../deployment/nixos/README.md). To have the CLI write a scrape config and run Prometheus for you, use `xinity up infra-prometheus`.

## Health Endpoint

Every service answers `GET /health`: the gateway, dashboard, tether, daemon, and infoserver. It is a readiness check. `200` means the instance can serve its normal traffic, `503` means it cannot. The body is `{"ok":true}` or `{"ok":false}` and always matches the status code.

| Service | Answers `503` when |
|---|---|
| Gateway | The database is unreachable |
| Dashboard | The database is unreachable, or its migrations are not current |
| Tether | The database is unreachable |
| Infoserver | No models are loaded |
| Daemon | Never. A lost tether connection does not stop a node from serving |

A dependency a service keeps working without, such as Redis on the gateway or a failed catalog refresh on the infoserver, never changes the status code.

Use `/health` to route traffic and order startup, not as a liveness probe. A database outage makes every gateway and dashboard answer `503`, and restarting them fixes nothing.

### Details

A request carrying a `METRICS_AUTH` credential (HTTP Basic Auth, the same one `/metrics` takes) gets the full report: the result of every check, service details such as the daemon's tether connection and interconnect state, and the [deprecations](../deprecations.md) the install still depends on. A service without `METRICS_AUTH` never serves the details.

```bash
curl -u user:pass http://localhost:4121/health
# {"ok":true,"checks":{"database":"ok","redis":"ok"},"deprecations":[]}
```

### Container healthchecks

Each service binary accepts `--health`. It asks the instance running on the same machine for its `/health` and exits `0` on a `200`. The Docker Compose file uses it as the healthcheck of every Xinity container.

## Prometheus Metrics

Each of the gateway, dashboard, tether, daemon, and infoserver exposes a `GET /metrics` endpoint in Prometheus text format, protected by HTTP Basic Auth via the `METRICS_AUTH` environment variable (format: `user:pass`, comma-separated for multiple credentials). On the gateway, tether, daemon, and infoserver this is optional; when unset, the endpoint is open. On the dashboard, `METRICS_AUTH` is required.

### Shared runtime metrics

Every service above exports these alongside its own. They carry no service label, since Prometheus already attaches `job` and `instance` at scrape time.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `<service>_build_info` | gauge | `version`, `bun_version` | Running build. The value is always 1, so it joins onto other series by `instance`. The daemon's also carries `node_id` and `machine_name`. |
| `process_start_time_seconds` | gauge | | Process start as a unix timestamp. Uptime is `time() - process_start_time_seconds`, and a change means a restart. |
| `process_cpu_seconds_total` | counter | `mode` (`user`, `system`) | CPU time consumed. Use `rate()` for utilization. |
| `process_resident_memory_bytes` | gauge | | Resident set size. |
| `process_event_loop_lag_seconds` | histogram | | Event loop delay, sampled every 100ms. The clearest signal for a process that is up and idle but not responding. |

Event loop lag is a cumulative histogram, so pick the window at query time: `histogram_quantile(0.99, rate(process_event_loop_lag_seconds_bucket[5m]))`. Being cumulative, it aggregates across instances and is unaffected by how many Prometheus servers scrape the target.

### Shared HTTP metrics

Every service serves these under the same names, so one query shape works across the fleet. Scope by `job`, or a query sums all four services together.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status` | Requests by method, matched route, and response status |
| `http_request_duration_seconds` | histogram | `method`, `route` | Request duration in seconds |
| `http_requests_in_flight` | gauge | `method`, `route` | Requests currently being served |

`route` is always a bounded pattern, never a raw path: the dashboard reports SvelteKit's matched `route.id`, the daemon reports `/proxy/*` for proxied inference, and anything unmatched reports `<unmatched>`. A path matching no route can therefore never mint a new series.

Error rate comes from `status`, so there is no separate errors counter:

```
sum(rate(http_requests_total{job="xinity-gateway",status=~"[45].."}[5m]))
  / sum(rate(http_requests_total{job="xinity-gateway"}[5m]))
```

### Gateway metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `gateway_time_to_first_token_milliseconds` | histogram | `deployment` | Time to first token (streaming) |
| `gateway_model_requests_total` | counter | `model`, `status`, `key_id`, `org_id` | Requests per model (success/failure) |
| `gateway_client_disconnects_total` | counter | `endpoint` | Client disconnections during streaming |
| `gateway_backend_errors_total` | counter | `model`, `status` | Backend errors by model and HTTP status |
| `gateway_input_tokens` | histogram | `model`, `key_id`, `org_id` | Input tokens per request |
| `gateway_output_tokens` | histogram | `model`, `key_id`, `org_id` | Output tokens per request |
| `gateway_generation_tokens_per_second` | histogram | `deployment` | Output token throughput |
| `gateway_input_tokens_total` | counter | `model`, `key_id`, `org_id` | Cumulative input tokens |
| `gateway_output_tokens_total` | counter | `model`, `key_id`, `org_id` | Cumulative output tokens |

Load-balancer decision metrics (see [Load Balancing](gateway.md#load-balancing)). `host`, `node_id`, and `machine_name` all identify the same backend node; `node_id` is the stable join key, `machine_name` is the readable label, `host` is the raw `host:port` used internally. `deployment` on these metrics is the deployment's public specifier (the org-facing name used to address it via the API), matching the `deployment` label already used by `gateway_time_to_first_token_milliseconds` and `gateway_generation_tokens_per_second` above. It is not the resolved provider-side model name that `gateway_model_requests_total` etc. use as `model`, since the load balancer picks a host before that name is resolved.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `gateway_lb_candidate_hosts` | histogram | `deployment`, `bucket` | Number of eligible hosts considered per decision. A deployment stuck at 1 explains skewed traffic without any load-balancer bug. |
| `gateway_lb_selections_total` | counter | `host`, `node_id`, `machine_name`, `deployment`, `bucket`, `strategy`, `reason` | Host selections, with `reason` = `single_candidate`, `random`, `round_robin`, `least_connections`, `prefix_affinity_hit`, or `redis_fallback` |
| `gateway_lb_active_connections` | gauge | `host`, `node_id`, `machine_name` | In-flight connections as tracked by the least-connections strategy (mirrors the cache counter it decides on) |
| `gateway_lb_prefix_affinity_total` | counter | `outcome` (`hit`, `miss`, `ignored`) | Prefix-cache affinity lookups: hint found and honored, not found, or found but overridden by the strategy |
| `gateway_lb_canary_split_total` | counter | `deployment`, `bucket` (`final`, `early`) | Canary routing decisions, only recorded when a deployment has an early model. `bucket` is the bucket that served the request |
| `gateway_lb_canary_fallback_total` | counter | `deployment`, `from`, `to` (`final`, `early`) | Requests served by the other model of a canary deployment because the one picked by the traffic split had no ready hosts |
| `gateway_lb_redis_fallback_total` | counter | `strategy` | Cache errors that forced a fallback to random selection |

### Dashboard metrics

Only the shared runtime and HTTP metrics above.

### Tether metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `tether_connected_nodes` | gauge | | Daemons currently holding an SSE connection |
| `tether_sse_connections_total` | counter | | SSE connections established |
| `tether_sse_connection_duration_seconds` | histogram | `reason` | How long each closed connection lasted, by why it closed |
| `tether_desired_state_pushes_total` | counter | | Desired-state events pushed to daemons |
| `tether_request_rejections_total` | counter | `endpoint` (`stream`, `status`), `reason` | Daemon requests refused before any work: `unauthorized`, `unauthorized_stale`, `unauthorized_replayed`, `invalid_payload`, `protocol_mismatch`, `registration_failed`, `identity_mismatch`, `invalid_signature`, `installation_not_owned`, `database_unavailable`, `method_not_allowed` |

A daemon connection is meant to last as long as the node is up, so the connection-duration histogram is the primary health signal: observations in the low buckets mean the fleet is reconnecting, and `reason` says why. `cancel` covers anything that tore down the socket from the far side (daemon restart, network drop, an idle timeout closing the connection), `superseded` means the same node opened a second connection, `write_failed` and `keepalive_failed` mean the tether could no longer write to the stream, `shutdown` is a clean tether stop.

`protocol_mismatch` rejections are the signal to watch after upgrading: daemons running an older protocol are refused at the handshake and retry indefinitely, so a nonzero rate means part of the fleet is stuck on the wrong version.

### Infoserver metrics

Catalog metrics carry `catalog`: `models` for the current format, `legacy` for the deprecated v1 catalog.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `infoserver_catalog_models` | gauge | `catalog` | Models the catalog currently serves |
| `infoserver_catalog_last_success_timestamp_seconds` | gauge | `catalog` | Unix time the catalog last swapped in a freshly loaded set of models |
| `infoserver_catalog_refreshes_total` | counter | `catalog`, `outcome` (`success`, `failure`) | Catalog refreshes. A failure keeps serving the previous catalog |
| `infoserver_catalog_refresh_duration_seconds` | histogram | `catalog` | Time to re-read the model files and re-fetch includes |
| `infoserver_include_fetch_failures_total` | counter | `catalog` | Include URLs that could not be fetched during a refresh |
| `infoserver_rate_limited_total` | counter | `limiter` (`export`, `api`) | Requests refused with 429 by a per-client rate limit |

A catalog that has gone stale shows as `time() - infoserver_catalog_last_success_timestamp_seconds` growing past a few refresh intervals. Requests to the deprecated v1 surface appear in `http_requests_total` under the `/models/v1.*` and `/api/v1/*` routes.

### Daemon metrics

All `daemon_*` metrics carry a `node_id` label, plus `machine_name` when the node has a display name set. GPU metrics additionally carry `gpu` (index) and `uuid`.

| Metric | Type | Description |
|---|---|---|
| `daemon_up` | gauge | Always 1 when the daemon is running |
| `daemon_gpu_sample_failures_total` | counter | GPU telemetry poll failures |
| `daemon_gpu_info` | gauge | GPU identity (name, driver version) |
| `daemon_gpu_utilization_percent` | gauge | Compute utilization (0-100) |
| `daemon_gpu_memory_utilization_percent` | gauge | Memory controller utilization |
| `daemon_gpu_memory_used_mb` | gauge | GPU memory in use (MiB) |
| `daemon_gpu_memory_total_mb` | gauge | Total GPU memory (MiB) |
| `daemon_gpu_temperature_celsius` | gauge | GPU temperature |
| `daemon_gpu_power_draw_watts` | gauge | Measured or estimated power draw |
| `daemon_gpu_power_limit_watts` | gauge | Power limit |
| `daemon_gpu_throttled` | gauge | 1 when clocks are held down by the power cap, a thermal slowdown, or a hardware slowdown |
| `daemon_gpu_ecc_errors_total` | counter | ECC errors (labeled `type`: uncorrected or corrected) |
| `daemon_gpu_energy_wh_total` | counter | Cumulative energy since daemon start (Wh) |

### Engine metrics

vLLM engines bind to loopback, so the daemon scrapes each one whenever its own `/metrics` is scraped and forwards the `vllm:` series, labeled by vLLM's `model_name` and carrying the node labels from service discovery. Nothing else is forwarded, since the engine's `process_*` and `http_*` collectors share family names with the daemon's own. An engine that does not answer within two seconds is left out, and its absence is the only sign of that, as there is no per-engine `up`. Names and buckets are the engine's, so upstream vLLM dashboards apply and the set moves with the engine version.

The ones that answer whether prefix caching is working:

| Metric | Type | Description |
|---|---|---|
| `vllm:prefix_cache_queries_total` | counter | Prefix cache block lookups |
| `vllm:prefix_cache_hits_total` | counter | Lookups served from cache |
| `vllm:kv_cache_usage_perc` | gauge | KV cache in use, where 1 means full |
| `vllm:num_preemptions_total` | counter | Requests preempted to free cache blocks |

Hit rate is `rate(vllm:prefix_cache_hits_total[5m]) / rate(vllm:prefix_cache_queries_total[5m])`. A near-full cache with rising preemptions is ordinary eviction under load. Spare cache with no hits is structural, usually an architecture the engine version does not cache. Older engines call the gauge `vllm:gpu_cache_usage_perc`.

Ollama contributes nothing: no metrics endpoint, and no cache, preemption or queue state to expose. The gateway covers request rate, latency and tokens for ollama-backed models as it does for every engine.

## Service Discovery

The dashboard exposes `GET /metrics/sd/daemons` as an [HTTP service discovery](https://prometheus.io/docs/prometheus/latest/http_sd/) endpoint. It returns one target group per registered node (including offline ones, so Prometheus reports them as `up==0`). Each target includes:

- `__scheme__`: `https` or `http` based on the node's TLS configuration.
- `node_id`: the node's UUID.
- `machine_name`: the node's display name, only present when one is set.

This endpoint is protected by the same `METRICS_AUTH` Basic auth as `/metrics`. Prometheus should be configured to poll it every 3 minutes.

## Grafana Dashboards

Three pre-built dashboards live in `deployment/monitoring/dashboards/` and are always provisioned. A fourth, Xinity Logs, lives in `deployment/monitoring/dashboards-loki/` and needs Loki: the NixOS `xinity-ai-monitoring` module adds it when `logs.enable = true`, and Docker Compose's `monitoring` profile never does, since it runs no Loki or Alloy.

### Xinity Overview

High-level stats: gateway request rate, error rate, active requests, daemons up, GPU count, total GPU power. Dashboard service panels: HTTP request rate by route, CPU usage, resident memory, event loop lag, heap usage.

### Xinity Gateway

Traffic panels: request rate and latency by endpoint, requests by status, error rate, active requests, input/output token distributions, generation throughput. Model health panels: request rate by model, time-to-first-token, backend errors, client disconnects, failure rate. Organization usage panels: model requests by org, failure rate by org, cumulative token rate by org. Load balancing panels: requests per host, selection reason breakdown, mean candidate hosts and single-candidate share by deployment, in-flight connections per host, canary split, prefix-affinity outcome, Redis fallback events, canary fallback.

### Xinity GPU / Compute

GPU utilization, memory usage, temperature, power draw vs. limit (all as time series). GPU throttling as a state timeline.

### Xinity Logs (requires Loki)

Systemd journal logs for gateway, dashboard, infoserver, and daemon. Requires Loki and Grafana Alloy, provisioned only by the NixOS monitoring module (`logs.enable = true`); not available via the Docker Compose `monitoring` profile.

An Audit trail row adds a breakdown of audit events by action and the audit event stream. Those panels come from the dashboard's audit forwarder rather than the journal, so they stay empty unless `AUDIT_SINK_URL` points at Loki and the license carries the `audit-log` feature. The all-in-one module points the forwarder at the bundled Loki automatically when `monitoring.logs.enable = true`.

All dashboards are tagged `xinity-ai` and cross-linked via a shared navigation dropdown.

## Grafana Alerts

A set of alert rules lives in `deployment/monitoring/alerting/xinity-rules.yml` and is provisioned into Grafana's Xinity alert folder by both the Docker Compose `monitoring` profile and the NixOS monitoring module. They query the Prometheus datasource with the uid `xinity-prometheus`.

| Rule | Severity | Fires when |
|---|---|---|
| Gateway or dashboard down | critical | A gateway or dashboard instance has not been scraped for 5 minutes |
| Xinity service down | warning | A tether, infoserver, or daemon instance has not been scraped for 5 minutes |
| Event loop lag high | warning | p99 event loop lag of a service stays above 0.5s for 10 minutes |
| Gateway server error rate high | critical | More than 5% of a gateway's requests fail with a 5xx status for 10 minutes |
| Model backend failing | warning | More than 10% of a model's requests fail at the backend for 10 minutes |
| Daemons on an incompatible version | warning | The tether refuses daemons with a protocol mismatch |
| Daemons reconnecting repeatedly | warning | Daemon connections closing within a minute outnumber connected nodes over 15 minutes |
| Uncorrected GPU memory errors | critical | A GPU reports any uncorrected ECC error |
| GPU telemetry failing | warning | A daemon's GPU sampling keeps failing for 15 minutes |
| Model catalog refresh failing | warning | Every infoserver catalog refresh in the last 30 minutes failed |

Every rule carries a `severity` label to route on. Firing alerts appear under Alerting > Alert rules right away. To get notified, add a contact point under Alerting > Contact points (Slack, Microsoft Teams, a webhook, and many more) and select it as the default contact point under Alerting > Notification policies. Grafana's default contact point sends email and does nothing without an SMTP server.

The provisioned rules cannot be edited in the Grafana UI. To change a threshold, duplicate the rule, adjust the copy, and pause the original. On NixOS, set `grafana.alerts.enable = false` to skip the whole set. Contact points can also be provisioned from configuration: on NixOS through `services.grafana.provision.alerting.contactPoints`, with Docker Compose by adding a file to `deployment/monitoring/alerting/`.

## Deployment

### Docker Compose

The deployment Docker Compose file includes a `monitoring` profile:

```bash
docker compose --profile monitoring up -d
```

This starts Prometheus (v3.1.0, port 9090) and Grafana (v13.0.7, port 3000) with dashboards and alert rules pre-provisioned. Both bind to `127.0.0.1` by default.

Set `PROMETHEUS_URL` in the dashboard's environment to enable live GPU utilization and energy readings on the Compute page.

### NixOS

The `services.xinity-ai-monitoring` module provisions Prometheus, Grafana, and optionally Loki + Grafana Alloy:

```nix
services.xinity-ai-monitoring = {
  enable = true;
  basicAuthUsername = "prometheus";
  basicAuthPasswordFile = "/run/secrets/metrics-password";
  # Grafana is enabled by default
  logs.enable = true;  # Loki + Grafana Alloy for log aggregation
};
```

Key options:

| Option | Default | Description |
|---|---|---|
| `port` | `9090` | Prometheus port |
| `scrapeInterval` | `30s` | Global scrape interval |
| `retentionTime` | `15d` | Data retention |
| `gatewayTarget` | `localhost:4121` | Gateway metrics target |
| `dashboardTarget` | `localhost:5121` | Dashboard metrics target |
| `tetherTarget` | `localhost:4020` | Tether metrics target |
| `infoserverTarget` | `null` | Infoserver metrics target, scraped only when set |
| `grafana.port` | `6121` | Grafana port |
| `grafana.alerts.enable` | `true` | Provision the bundled alert rules |
| `logs.port` | `6122` | Loki port |
| `logs.retentionPeriod` | `168h` (7 days) | Log retention |

### Existing Prometheus and Grafana

A Prometheus and Grafana you already run can take over everything the bundled setups provide.

Add these jobs to your Prometheus configuration. The dashboards and alert rules select series by these job names, so keep them exactly as shown. The credentials are a `user:pass` pair from the `METRICS_AUTH` of the scraped services. Drop the infoserver job when you use the hosted catalog.

```yaml
scrape_configs:
  - job_name: xinity-gateway
    static_configs:
      - targets: [gateway.example.internal:4121]
    basic_auth: &auth 
      username: prometheus
      password_file: /etc/prometheus/xinity-metrics-password

  - job_name: xinity-dashboard
    static_configs:
      - targets: [dashboard.example.internal:5121]
    basic_auth: *auth

  - job_name: xinity-tether
    static_configs:
      - targets: [tether.example.internal:4020]
    basic_auth: *auth

  - job_name: xinity-infoserver
    static_configs:
      - targets: [infoserver.example.internal:8090]
    basic_auth: *auth

  - job_name: xinity-daemon
    http_sd_configs:
      - url: http://dashboard.example.internal:5121/metrics/sd/daemons
        refresh_interval: 3m
        basic_auth: *auth
    # Only needed when the daemons set METRICS_AUTH.
    basic_auth: *auth
```

Import the dashboards from `deployment/monitoring/dashboards/` under Dashboards > New > Import, or point a dashboard provider at that folder. They use whichever Prometheus datasource you pick, so no editing is needed. The Xinity Logs dashboard in `deployment/monitoring/dashboards-loki/` only shows data when Loki holds the services' systemd journal.

The alert rules in `deployment/monitoring/alerting/xinity-rules.yml` name their datasource by uid. Replace `xinity-prometheus` with the uid of your Prometheus datasource, which is the last part of the URL of its settings page, and place the result in Grafana's alerting provisioning folder:

```bash
sed 's/xinity-prometheus/<your-datasource-uid>/' deployment/monitoring/alerting/xinity-rules.yml \
  > /etc/grafana/provisioning/alerting/xinity-rules.yml
```

Do not change the uid of an existing provisioned datasource instead, since Grafana then fails to start. Grafana loads the rules on its next start. Notifications follow your default notification policy, as described in [Grafana Alerts](#grafana-alerts).

Set `PROMETHEUS_URL` in the dashboard's environment to your Prometheus to enable live GPU utilization and energy readings on the Compute page.
