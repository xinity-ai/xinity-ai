import { describe, expect, test } from "bun:test";
import { FakeHost } from "../../helpers/fake-host.ts";
import {
  type ComposeStack, stackPaths, inspectStack, parsePublishedPort, readStackFile, composeDrift, secretFileDrift,
  buildWriteFileCommand,
} from "../../../src/lib/infra/compose-service.ts";

const PUBLISHED: ComposeStack = {
  name: "postgres",
  displayName: "PostgreSQL",
  containerName: "xinity-ai-postgres",
  image: "postgres:17.4-alpine",
  containerPort: 5432,
  defaultPort: 5432,
  volumeName: "xinity-postgres-data",
};

const HOST_NETWORKED: ComposeStack = {
  name: "prometheus",
  displayName: "Prometheus",
  containerName: "xinity-ai-prometheus",
  image: "prom/prometheus:v3.1.0",
  defaultPort: 9090,
};

describe("parsePublishedPort", () => {
  test("recovers the published port for the stack's own container port", () => {
    expect(parsePublishedPort('- "127.0.0.1:5544:5432"', PUBLISHED)).toBe(5544);
  });

  test("ignores a mapping that belongs to a different container port", () => {
    expect(parsePublishedPort('- "127.0.0.1:5544:6379"', PUBLISHED)).toBe(5432);
  });

  test("falls back to the default when no published port is present", () => {
    expect(parsePublishedPort("services: {}", PUBLISHED)).toBe(5432);
  });

  test("a host-networked stack publishes nothing, so it always reports the default", () => {
    expect(parsePublishedPort('- "127.0.0.1:5544:9090"', HOST_NETWORKED)).toBe(9090);
  });
});

describe("buildWriteFileCommand", () => {
  test("writes through a heredoc so the content needs no escaping", () => {
    const cmd = buildWriteFileCommand(PUBLISHED, "/tmp/x.yml", "a: 1\nb: '2'");
    expect(cmd).toStartWith("cat > /tmp/x.yml << 'XINITY_POSTGRES_EOF_");
    expect(cmd).toContain("a: 1\nb: '2'");
    expect(cmd).not.toContain("chmod");
  });

  test("restricts the mode before the content is written when a mode is given", () => {
    expect(buildWriteFileCommand(PUBLISHED, "/tmp/x.env", "K=v", "600"))
      .toStartWith("touch /tmp/x.env && chmod 600 /tmp/x.env && cat > /tmp/x.env << ");
  });

  test("hands the file to its owner before restricting the mode", () => {
    expect(buildWriteFileCommand(PUBLISHED, "/tmp/x.yml", "a: 1", "600", "65534:65534"))
      .toStartWith("touch /tmp/x.yml && chown 65534:65534 /tmp/x.yml && chmod 600 /tmp/x.yml && cat > /tmp/x.yml << ");
  });
});

describe("inspectStack", () => {
  test("reports a fully provisioned stack (volume + compose file)", async () => {
    const host = new FakeHost({
      run: (a) => (a[0] === "docker" && a[1] === "volume" ? { ok: true } : undefined),
      files: { [stackPaths(PUBLISHED).composePath]: "services: {}\n" },
    });
    const existing = await inspectStack(host, PUBLISHED);
    expect(existing.volumeExists).toBe(true);
    expect(existing.composeFile).toContain("services");
  });

  test("reports a clean host (no volume, no compose file)", async () => {
    const host = new FakeHost({ run: () => ({ ok: false }) });
    const existing = await inspectStack(host, PUBLISHED);
    expect(existing.volumeExists).toBe(false);
    expect(existing.composeFile).toBeNull();
  });

  test("a stack with no named volume never probes for one", async () => {
    const host = new FakeHost({ run: () => ({ ok: true, output: "" }) });
    const existing = await inspectStack(host, HOST_NETWORKED);
    expect(existing.volumeExists).toBe(false);
    expect(host.calls.some((c) => c.includes("volume inspect"))).toBe(false);
  });
});

describe("readStackFile", () => {
  test("reads a root-only file through elevation when a plain read fails", async () => {
    const path = "/etc/xinity-ai/infra/redis/docker-compose.yml";
    const host = new FakeHost({ withElevation: (c) => (c === `cat ${path}` ? { output: "services: {}\n" } : undefined) });
    host.fileExists = async () => true;
    expect(await readStackFile(host, path)).toBe("services: {}\n");
  });

  test("does not elevate for a file that does not exist", async () => {
    const host = new FakeHost();
    expect(await readStackFile(host, "/nope")).toBeNull();
    expect(host.calls).toHaveLength(0);
  });
});

describe("composeDrift", () => {
  const written = [
    `    image: ${PUBLISHED.image}`,
    "    ports:",
    '      - "127.0.0.1:5432:5432"',
    "    volumes:",
    "      - xinity-postgres-data:/var/lib/postgresql/data",
  ].join("\n");

  test("finds nothing in the stack as it was written", () => {
    expect(composeDrift(PUBLISHED, written)).toEqual([]);
  });

  test("points out an image other than the pinned one", () => {
    expect(composeDrift(PUBLISHED, written.replace("17.4-alpine", "16"))).toEqual([
      "Runs postgres:16, this CLI sets up postgres:17.4-alpine",
    ]);
  });

  test("points out a port published beyond localhost, with or without an address", () => {
    expect(composeDrift(PUBLISHED, written.replace('"127.0.0.1:5432:5432"', '"5432:5432"'))).toEqual([
      "Publishes port 5432 on every interface, not only on 127.0.0.1",
    ]);
    expect(composeDrift(PUBLISHED, written.replace("127.0.0.1:", "0.0.0.0:"))).toEqual([
      "Publishes port 5432 on 0.0.0.0, not only on 127.0.0.1",
    ]);
  });

  test("points out a host-networked listener moved off localhost", () => {
    const file = `    image: ${HOST_NETWORKED.image}\n      - '--web.listen-address=0.0.0.0:9090'`;
    expect(composeDrift(HOST_NETWORKED, file)).toEqual(["Listens on 0.0.0.0:9090, not only on 127.0.0.1"]);
  });
});

describe("secretFileDrift", () => {
  const modeHost = (mode: string) => new FakeHost({ run: (a) => (a[0] === "stat" ? { ok: true, output: `${mode}\n` } : undefined) });

  test("accepts a file only its owner can read", async () => {
    expect(await secretFileDrift(modeHost("600"), ["/x.env"])).toEqual([]);
  });

  test("points out a file others can read", async () => {
    expect(await secretFileDrift(modeHost("644"), ["/x.env"])).toEqual([
      "/x.env is readable by other users (mode 644), the default is 600",
    ]);
  });

  test("stays quiet when the mode cannot be read", async () => {
    expect(await secretFileDrift(new FakeHost(), ["/x.env"])).toEqual([]);
  });
});
