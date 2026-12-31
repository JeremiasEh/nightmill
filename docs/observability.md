# Metrics and traces

## Prometheus

`GET /api/v1/metrics` answers in Prometheus' text format. It needs a login like the rest of the [API](api.md): make an [API token](api.md#api-tokens) of the organization with the role `viewer` for Prometheus. Since the metrics count every project, only administrators and the organization's tokens may read them, not a person's own token or session.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: nightmill
    metrics_path: /api/v1/metrics
    scheme: https
    authorization:
      credentials_file: /etc/prometheus/nightmill-token # nmt_…
    static_configs:
      - targets: [nightmill.example.com]
```

nightmill answers only to its own address (`http.publicUrl`), against DNS rebinding: scrape that address, or `localhost` on the host itself. In [Kubernetes](kubernetes.md), the server's network policy lets in anything on its web port; scrape the service, with `Host` set as the ingress has it.

| Metric                                                                                           | Type      | Labels                                |
| ------------------------------------------------------------------------------------------------ | --------- | ------------------------------------- |
| `nightmill_tickets`                                                                              | gauge     | `project`, `status`                   |
| `nightmill_runs_total`: finished runs                                                            | counter   | `project`, `stage`, `model`, `status` |
| `nightmill_runs_active`: queued or going on                                                      | gauge     | `project`, `stage`, `status`          |
| `nightmill_model_failovers_total`: runs on a fallback model                                      | counter   | `project`, `from`, `to`               |
| `nightmill_change_failures_total`: merged changes failed afterwards                              | counter   | `project`, `source`                   |
| `nightmill_project_autonomy_tightened`: 1 while nightmill tightened it                           | gauge     | `project`                             |
| `nightmill_host_paused_seconds`: until a code host or tracker that asked to wait is asked again  | gauge     | `host`                                |
| `nightmill_server_workers`: job workers of each server with a recent sign of life                | gauge     | `instance`                            |
| `nightmill_audit_forward_behind`: audit entries a target has yet to get                          | gauge     | `target`                              |
| `nightmill_push_messages_total`: push messages to people's browsers and phones, when they are on | counter   | `outcome`: `sent` or `failed`         |
| `nightmill_audit_forward_failing`: 1 while sending to a target fails                             | gauge     | `target`                              |
| `nightmill_model_tokens_total`                                                                   | counter   | `project`, `model`, `direction`       |
| `nightmill_model_cost_usd_total`                                                                 | counter   | `project`, `model`                    |
| `nightmill_run_duration_seconds` (`_sum`, `_count`)                                              | summary   | `project`, `stage`                    |
| `nightmill_http_requests_total`                                                                  | counter   | `method`, `route`, `status`           |
| `nightmill_http_request_duration_seconds`                                                        | histogram | `method`, `route`                     |
| `nightmill_process_resident_memory_bytes`, `nightmill_process_uptime_seconds`                    | gauge     |                                       |
| `nightmill_build_info`                                                                           | gauge     | `version`                             |

Tickets, runs, tokens and cost are counted from the database at each scrape, so they survive restarts; requests are counted since the server started. A token sees the numbers of its organization only; paused hosts (named by the code host's name in the settings, or a tracker's plugin with a hash) and servers are the installation's.

With [several servers](kubernetes.md#several-servers), requests, memory and uptime are each pod's own: scrape the pods one by one (Prometheus' `kubernetes_sd_configs` with role `pod`), not through the Ingress.

For example, what the models cost per project in the last day: `sum by (project) (increase(nightmill_model_cost_usd_total[1d]))`.

### Grafana

[`examples/grafana/nightmill.json`](../examples/grafana/nightmill.json) is a dashboard for these metrics: cost per day, tokens, finished and active runs, tickets, the average run by stage, the API's slowest requests and errors, memory, version and uptime, filtered by project. Import it under Dashboards → New → Import and choose your Prometheus data source.

## OpenTelemetry traces

nightmill sends traces to an OpenTelemetry collector when OpenTelemetry's usual variables are set for the server:

| Variable                             | Meaning                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        | The collector, such as `http://otel-collector:4318`; traces go to `/v1/traces` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | The whole address for traces instead                                           |
| `OTEL_EXPORTER_OTLP_HEADERS`         | Headers, as `key=value,key2=value2`, such as a token for a hosted backend      |
| `OTEL_SERVICE_NAME`                  | Default `nightmill`                                                            |
| `OTEL_TRACES_EXPORTER=none`          | Sends none                                                                     |

It speaks OTLP over HTTP in JSON, which collectors take on port 4318. What goes out:

- **A span for each API request**, named by its route, such as `GET /api/v1/tickets`. A `traceparent` header from the caller (W3C trace context) puts it into the caller's trace.
- **A span for each run**, from its start to its end, with project, ticket, stage, attempt, status, model, tokens (`gen_ai.usage.input_tokens`, `…output_tokens`) and cost. All runs of a ticket are one trace, whose id is the ticket's id without dashes, so a ticket's way through the stages shows as one timeline.

No code, prompts or ticket texts go into spans. If the collector cannot be reached, spans are dropped and the server's log says so once.

**With Docker Compose**, set the variables in `compose.override.yaml`:

```yaml
services:
  server:
    environment:
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
```

**With Helm**, under `server.env`:

```yaml
server:
  env:
    - { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: "http://otel-collector.monitoring:4318" }
```
