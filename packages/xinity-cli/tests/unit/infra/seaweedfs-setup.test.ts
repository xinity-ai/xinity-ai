import { describe, expect, test } from "bun:test";
import {
  buildComposeFile, buildS3Config, buildSeaweedfsCommands, parseBucket, parseS3Keys, type SeaweedfsPlan,
} from "../../../src/lib/infra/seaweedfs-setup.ts";
import type { ComposeCmd } from "../../../src/lib/infra/docker-stack.ts";

const compose: ComposeCmd = { docker: "docker", sub: ["compose"] };

const fresh: SeaweedfsPlan = {
  compose,
  endpoint: "http://127.0.0.1:8333",
  bucket: "xinity-media",
  keys: { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "s3cr3t" },
  files: { s3Config: '{"identities":[]}', composeFile: buildComposeFile(8333, "xinity-media") },
};

describe("buildComposeFile", () => {
  test("pins the image the dev compose.yaml uses", () => {
    expect(buildComposeFile(8333, "b")).toContain("image: chrislusf/seaweedfs:3.75");
  });

  test("publishes only the S3 port, on localhost", () => {
    const file = buildComposeFile(9000, "b");
    expect(file).toContain('"127.0.0.1:9000:8333"');
    expect(file.match(/^\s+- "[^"]*:\d+:\d+"$/gm)).toHaveLength(1);
  });

  test("starts S3 with the mounted identity config, read-only", () => {
    const file = buildComposeFile(8333, "b");
    expect(file).toContain("/etc/xinity-ai/infra/seaweedfs/config/s3.json:/etc/seaweedfs/s3.json:ro");
    expect(file).toContain('"-s3.config=/etc/seaweedfs/s3.json"');
  });

  test("persists data in a named volume, not the stack directory", () => {
    expect(buildComposeFile(8333, "b")).toContain("xinity-seaweedfs-data:/data");
  });
});

describe("reading an existing stack back", () => {
  test("recovers the bucket from the compose file it was written into", () => {
    expect(parseBucket(buildComposeFile(8333, "my-media"))).toBe("my-media");
  });

  test("recovers the keys from the identity config", () => {
    expect(parseS3Keys(buildS3Config("AK", "SK"))).toEqual({ accessKeyId: "AK", secretAccessKey: "SK" });
  });

  test("finds no keys in an identity config without identities or in broken json", () => {
    expect(parseS3Keys('{"identities":[]}')).toBeUndefined();
    expect(parseS3Keys("{")).toBeUndefined();
  });
});

describe("buildSeaweedfsCommands", () => {
  const commands = buildSeaweedfsCommands(fresh);
  const s3Config = commands.findIndex((c) => c.includes("config/s3.json"));
  const up = commands.findIndex((c) => c.startsWith("docker compose") && c.endsWith(" up -d"));

  test("restricts the identity config to root before writing the keys into it", () => {
    expect(commands[s3Config]).toStartWith(
      "touch /etc/xinity-ai/infra/seaweedfs/config/s3.json && chmod 600 /etc/xinity-ai/infra/seaweedfs/config/s3.json && cat >",
    );
  });

  test("starts the stack only once its files are written", () => {
    expect(s3Config).toBeLessThan(up);
    expect(commands.findIndex((c) => c.includes("docker-compose.yml") && c.includes("cat >"))).toBeLessThan(up);
  });

  test("creates the bucket last, through weed shell in the container", () => {
    expect(commands.at(-1)).toBe(
      'echo "s3.bucket.create -name xinity-media" | docker compose -f /etc/xinity-ai/infra/seaweedfs/docker-compose.yml exec -T seaweedfs weed shell',
    );
  });

  test("downloads nothing onto the host", () => {
    expect(commands.some((c) => c.includes("curl") || c.includes("tar "))).toBe(false);
  });

  test("an existing stack is only started, never rewritten", () => {
    const reused = buildSeaweedfsCommands({ compose, endpoint: fresh.endpoint, bucket: "xinity-media" });
    expect(reused.some((c) => c.includes("cat >"))).toBe(false);
    expect(reused[0]).toEndWith(" up -d");
  });
});
