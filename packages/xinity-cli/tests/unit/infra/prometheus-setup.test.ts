import { describe, expect, test } from "bun:test";
import { buildPrometheusConfig, buildComposeFile, buildPrometheusProvisionCommands } from "../../../src/lib/infra/prometheus-setup.ts";
import type { ComposeCmd } from "../../../src/lib/infra/docker-stack.ts";

// Both files are built by string concatenation, so the only failure mode worth
// testing is a document Prometheus or Compose would reject or silently misread.
// Parsing the output catches that; substring matching cannot.

type ScrapeJob = {
  job_name: string;
  metrics_path: string;
  scheme?: string;
  basic_auth?: Record<string, string>;
  static_configs?: { targets: string[] }[];
  http_sd_configs?: { url: string; refresh_interval: string; basic_auth?: Record<string, string> }[];
};

function parseConfig(yml: string) {
  return Bun.YAML.parse(yml) as { global: Record<string, string>; scrape_configs: ScrapeJob[] };
}

const base = {
  scrapeInterval: "30s",
  gatewayTarget: "localhost:4121",
  dashboardTarget: "localhost:5121",
  tetherTarget: "localhost:4020",
  daemonSdUrl: "http://localhost:5121/metrics/sd/daemons",
};

describe("buildPrometheusConfig", () => {
  test("every xinity component ends up as a job aimed at its own target", () => {
    const cfg = parseConfig(buildPrometheusConfig(base));

    expect(cfg.global.scrape_interval).toBe("30s");
    expect(
      cfg.scrape_configs.map((j) => [
        j.job_name,
        j.static_configs?.[0]!.targets[0] ?? j.http_sd_configs![0]!.url,
      ]),
    ).toEqual([
      ["xinity-gateway", "localhost:4121"],
      ["xinity-dashboard", "localhost:5121"],
      ["xinity-tether", "localhost:4020"],
      ["xinity-daemon", "http://localhost:5121/metrics/sd/daemons"],
    ]);
    expect(cfg.scrape_configs.every((j) => j.metrics_path === "/metrics")).toBe(true);
    expect(cfg.scrape_configs.some((j) => j.basic_auth)).toBe(false);
  });

  test("the infoserver is scraped only when a target is given", () => {
    const jobNames = (cfg: ReturnType<typeof parseConfig>) => cfg.scrape_configs.map((j) => j.job_name);

    expect(jobNames(parseConfig(buildPrometheusConfig(base)))).not.toContain("xinity-infoserver");

    const cfg = parseConfig(buildPrometheusConfig({ ...base, infoserverTarget: "localhost:8090" }));
    const infoserver = cfg.scrape_configs.find((j) => j.job_name === "xinity-infoserver")!;
    expect(infoserver.static_configs![0]!.targets).toEqual(["localhost:8090"]);
    expect(infoserver.metrics_path).toBe("/metrics");
  });

  test("the service credential covers every static scrape and the SD request, the daemon one only the daemon scrape", () => {
    const cfg = parseConfig(buildPrometheusConfig({
      ...base,
      infoserverTarget: "localhost:8090",
      serviceAuth: { username: "svc", password: "svcpass" },
      daemonAuth: { username: "scrape", password: "scrapepass" },
    }));
    const daemon = cfg.scrape_configs.find((j) => j.job_name === "xinity-daemon")!;
    const staticJobs = cfg.scrape_configs.filter((j) => j.static_configs);

    expect(staticJobs.map((j) => j.job_name)).toEqual(["xinity-gateway", "xinity-dashboard", "xinity-tether", "xinity-infoserver"]);
    expect(staticJobs.every((j) => j.basic_auth?.username === "svc" && j.basic_auth.password === "svcpass")).toBe(true);
    expect(daemon.http_sd_configs![0]!.basic_auth).toEqual({ username: "svc", password: "svcpass" });
    expect(daemon.basic_auth).toEqual({ username: "scrape", password: "scrapepass" });
  });

  test("https targets carry an explicit scheme, http ones rely on the Prometheus default", () => {
    const cfg = parseConfig(buildPrometheusConfig({ ...base, gatewayScheme: "https" }));
    const byName = (name: string) => cfg.scrape_configs.find((j) => j.job_name === name)!;

    expect(byName("xinity-gateway").scheme).toBe("https");
    expect(byName("xinity-dashboard").scheme).toBeUndefined();
  });
});

describe("buildComposeFile", () => {
  const configPath = "/etc/xinity-ai/infra/prometheus/prometheus.yml";

  test("host-networked prometheus with the config mounted read-only and a persistent tsdb", () => {
    const compose = Bun.YAML.parse(buildComposeFile(9091, configPath)) as {
      services: Record<string, { image: string; network_mode: string; command: string[]; volumes: string[] }>;
      volumes: Record<string, unknown>;
    };
    const prometheus = compose.services.prometheus!;

    expect(prometheus.image).toBe("prom/prometheus:v3.1.0");
    expect(prometheus.network_mode).toBe("host");
    expect(prometheus.command).toContain("--web.listen-address=127.0.0.1:9091");
    expect(prometheus.volumes).toContain(`${configPath}:/etc/prometheus/prometheus.yml:ro`);
    expect(Object.keys(compose.volumes)).toContain("xinity-prometheus-data");
  });
});

describe("buildPrometheusProvisionCommands", () => {
  const compose: ComposeCmd = { docker: "docker", sub: ["compose"] };

  test("writes the scrape config readable only by the user the compose file runs prometheus as", () => {
    const composeFile = buildComposeFile(9091, "/etc/xinity-ai/infra/prometheus/prometheus.yml");
    const { user } = (Bun.YAML.parse(composeFile) as { services: Record<string, { user: string }> }).services.prometheus!;

    const commands = buildPrometheusProvisionCommands({ compose, port: 9091, url: "http://localhost:9091", files: { configFile: "global: {}", composeFile } });

    const configWrite = commands.find((command) => /cat > \S+\/prometheus\.yml /.test(command));
    expect(configWrite).toMatch(new RegExp(`^touch (\\S+) && chown ${user} \\1 && chmod 600 \\1 && cat > \\1 `));
  });
});
