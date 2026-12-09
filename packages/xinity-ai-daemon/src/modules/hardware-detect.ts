import { $ } from "bun";
import { totalmem, hostname } from "node:os";
import { readdir, readFile, readlink } from "node:fs/promises";
import { z } from "zod";
import type { GpuInfo } from "common-env";
import type { GpuVendor } from "common-env/model-catalog";
import { rootLogger } from "../logger";

const log = rootLogger.child({ name: "hardware-detect" });

// ─── Types ───────────────────────────────────────────────────────────────────

export type DetectedGpu = GpuInfo & { vendor: GpuVendor };

export type GpuRuntimeStats = {
  name: string;
  totalMemory: number;
  usedMemory: number;
  freeMemory: number;
};

export type CapacitySource =
  | "nvidia"
  | "amd"
  | "intel"
  | "mixed"
  | "unified-memory"
  | "system-ram";

export type HardwareProfile = {
  gpus: DetectedGpu[];
  gpuCount: number;
  /** Usable model capacity in GB; stored in DB and used for scheduling. */
  detectedCapacityGb: number;
  /** Full physical VRAM or system RAM in GB; denominator for vLLM --gpu-memory-utilization. */
  physicalCapacityGb: number;
  systemRamMb: number;
  /** RAM installations may use, in decimal GB. */
  hostMemoryGb?: number;
  source: CapacitySource;
};

// ─── Unit conversions ────────────────────────────────────────────────────────

function mbToGb(mb: number): number {
  return Math.floor((mb * 2 ** 20) / 1e9);
}

function bytesToMb(bytes: number): number {
  return Math.floor(bytes / (1024 * 1024));
}

// nvidia-smi prints an eight-digit domain ("00000000:01:00.0"), sysfs and the other vendor tools
// print at least four. One spelling lets a card be matched across tools.
export function normalizePciBusId(raw: string | null | undefined): string | null {
  const match = raw?.trim().match(/^([0-9a-f]{1,8}):([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])$/i);
  if (!match) {
    return null;
  }
  const [, domain, bus, device, fn] = match;
  return `${Number.parseInt(domain!, 16).toString(16).padStart(4, "0")}:${bus}:${device}.${fn}`.toLowerCase();
}

function pciBusIdField(raw: string | null | undefined): { pciBusId?: string } {
  const pciBusId = normalizePciBusId(raw);
  return pciBusId ? { pciBusId } : {};
}

function getSystemRamMb(): number {
  return bytesToMb(totalmem());
}

// ─── NVIDIA detection (nvidia-smi) ──────────────────────────────────────────

// nvidia-smi refuses the whole query when it does not know one field, so the optional trailing
// fields are dropped one by one instead of losing every card.
const NVIDIA_QUERY_FIELDS = [
  "index,name,memory.total,uuid,pci.bus_id",
  "index,name,memory.total,uuid",
  "index,name,memory.total",
];

async function detectNvidiaGpus(): Promise<DetectedGpu[]> {
  for (const fields of NVIDIA_QUERY_FIELDS) {
    const result = await $`nvidia-smi --query-gpu=${fields} --format=csv,noheader,nounits`.quiet().nothrow();
    if (result.exitCode === 0) {
      return parseNvidiaSmiOutput(result.text());
    }
  }
  return [];
}

function parseNvidiaCsvLines<T>(csv: string, parseLine: (line: string) => T | null): T[] {
  return csv
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map(parseLine)
    .filter((x): x is T => x !== null);
}

export function parseNvidiaSmiOutput(csv: string): DetectedGpu[] {
  return parseNvidiaCsvLines(csv, parseNvidiaSmiLine);
}

function parseNvidiaSmiLine(line: string): DetectedGpu | null {
  const [index, name, totalMemory, uuid, busId] = line.split(",").map((s) => s.trim());
  if (!name) return null;

  return {
    vendor: "nvidia",
    name,
    vramMb: Number(totalMemory) || 0,
    ...(index && Number.isInteger(Number(index)) ? { index: Number(index) } : {}),
    ...(uuid ? { uuid } : {}),
    ...pciBusIdField(busId),
  };
}

export async function getNvidiaRuntimeStats(): Promise<GpuRuntimeStats[]> {
  const output =
    await $`nvidia-smi --query-gpu=index,name,memory.total,memory.used,memory.free --format=csv,noheader,nounits`
      .throws(false)
      .text();

  if (!output.trim()) return [];

  return parseNvidiaRuntimeOutput(output);
}

export function parseNvidiaRuntimeOutput(csv: string): GpuRuntimeStats[] {
  return parseNvidiaCsvLines(csv, parseNvidiaRuntimeLine);
}

function parseNvidiaRuntimeLine(line: string): GpuRuntimeStats | null {
  const [_index, name, totalMemory, usedMemory, freeMemory] = line
    .split(",")
    .map((s) => s.trim());
  if (!name) return null;

  return {
    name,
    totalMemory: Number(totalMemory) || 0,
    usedMemory: Number(usedMemory) || 0,
    freeMemory: Number(freeMemory) || 0,
  };
}

// ─── AMD detection ──────────────────────────────────────────────────────────
//
// Primary: /sys/class/drm/ sysfs interface (works with just the kernel driver)
// Fallback: rocm-smi CLI tool

const AMD_PCI_VENDOR_ID = "0x1002";
const DRM_SYSFS_PATH = "/sys/class/drm";

async function detectAmdGpus(): Promise<DetectedGpu[]> {
  const sysfsGpus = await detectAmdGpusSysfs();
  if (sysfsGpus.length > 0) return sysfsGpus;

  return detectAmdGpusRocmSmi();
}

async function detectAmdGpusSysfs(): Promise<DetectedGpu[]> {
  const cards = await listDrmCardsForVendor(AMD_PCI_VENDOR_ID);
  const gpus: DetectedGpu[] = [];

  for (const cardPath of cards) {
    const gpu = await readAmdGpuFromSysfs(cardPath);
    if (gpu) gpus.push(gpu);
  }

  return gpus;
}

async function listDrmCardsForVendor(vendorId: string): Promise<string[]> {
  try {
    const entries = await readdir(DRM_SYSFS_PATH);
    const cardDirs = entries.filter((e) => /^card\d+$/.test(e));

    const matching: string[] = [];
    for (const card of cardDirs) {
      const vendor = await readSysfsFile(`${DRM_SYSFS_PATH}/${card}/device/vendor`);
      if (vendor === vendorId) {
        matching.push(`${DRM_SYSFS_PATH}/${card}`);
      }
    }
    return matching;
  } catch (err) {
    log.debug({ err }, "Failed to read DRM sysfs path, assuming no DRM devices");
    return [];
  }
}

async function readAmdGpuFromSysfs(cardPath: string): Promise<DetectedGpu | null> {
  const vramBytesStr = await readSysfsFile(`${cardPath}/device/mem_info_vram_total`);
  if (!vramBytesStr) return null;

  const vramBytes = Number(vramBytesStr);
  if (isNaN(vramBytes) || vramBytes <= 0) return null;

  const [productName, pciDeviceId, uniqueId, deviceLink] = await Promise.all([
    readSysfsFile(`${cardPath}/device/product_name`),
    readSysfsFile(`${cardPath}/device/device`),
    readSysfsFile(`${cardPath}/device/unique_id`),
    readlink(`${cardPath}/device`).catch(() => null),
  ]);
  return {
    vendor: "amd",
    name: amdCardName(productName, pciDeviceId),
    vramMb: bytesToMb(vramBytes),
    ...amdRocrUuidField(uniqueId),
    ...pciBusIdField(deviceLink?.split("/").pop()),
  };
}

// Cards of one model must share a name, so the name comes from the model and never the card slot.
export function amdCardName(productName: string | null, pciDeviceId: string | null): string {
  if (productName) {
    return productName;
  }
  return pciDeviceId ? `AMD GPU ${pciDeviceId}` : "AMD GPU";
}

// ROCr reports a card's UUID as "GPU-" and the zero-padded lowercase hex of the same 64-bit id the
// driver prints to unique_id, and ROCR_VISIBLE_DEVICES accepts it. Cards without the id have none.
export function amdRocrUuidField(uniqueId: string | null): { uuid?: string } {
  const hex = uniqueId?.trim().toLowerCase().replace(/^0x/, "");
  if (!hex || !/^[0-9a-f]{1,16}$/.test(hex) || /^0+$/.test(hex)) {
    return {};
  }
  return { uuid: `GPU-${hex.padStart(16, "0")}` };
}

async function readSysfsFile(path: string): Promise<string | null> {
  try {
    const content = await readFile(path, "utf-8");
    return content.trim();
  } catch {
    return null;
  }
}

async function detectAmdGpusRocmSmi(): Promise<DetectedGpu[]> {
  const output = await $`rocm-smi --showmeminfo vram --json`.throws(false).text();
  return parseRocmSmiOutput(output);
}

const rocmSmiCardSchema = z.looseObject({ "VRAM Total Memory (B)": z.string().regex(/^\d+$/) });

export function parseRocmSmiOutput(json: string): DetectedGpu[] {
  let cards: unknown;
  try {
    cards = JSON.parse(json);
  } catch {
    return [];
  }
  if (typeof cards !== "object" || cards === null) {
    return [];
  }
  return Object.entries(cards).flatMap(([key, card]): DetectedGpu[] => {
    const index = key.match(/^card(\d+)$/)?.[1];
    const parsed = rocmSmiCardSchema.safeParse(card);
    if (index === undefined || !parsed.success) {
      return [];
    }
    return [{ vendor: "amd", name: `AMD GPU ${index}`, vramMb: bytesToMb(Number(parsed.data["VRAM Total Memory (B)"])) }];
  });
}

function parseRocmSmiGpuLines<T>(text: string, parseLine: (line: string) => T | null): T[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("GPU["))
    .map(parseLine)
    .filter((x): x is T => x !== null);
}

export async function getAmdRuntimeStats(): Promise<GpuRuntimeStats[]> {
  const output = await $`rocm-smi --showmeminfo vram`.throws(false).text();

  if (!output.trim()) return [];

  return parseRocmSmiRuntimeOutput(output);
}

export function parseRocmSmiRuntimeOutput(text: string): GpuRuntimeStats[] {
  return parseRocmSmiGpuLines(text, parseRocmSmiRuntimeLine);
}

function parseRocmSmiRuntimeLine(line: string): GpuRuntimeStats | null {
  const match = line.match(
    /GPU\[(\d+)\]\s*:\s*(\d+)\s*MB\s*total,\s*(\d+)\s*MB\s*used,\s*(\d+)\s*MB\s*free/i
  );
  if (!match) return null;

  const [, index, totalMemory, usedMemory, freeMemory] = match;
  return {
    name: `AMD GPU ${index}`,
    totalMemory: Number(totalMemory) || 0,
    usedMemory: Number(usedMemory) || 0,
    freeMemory: Number(freeMemory) || 0,
  };
}

// ─── Intel detection (xpu-smi) ──────────────────────────────────────────────

async function detectIntelGpus(): Promise<DetectedGpu[]> {
  const deviceIds = await listIntelXpuDeviceIds();
  if (deviceIds.length === 0) return [];

  const gpus: DetectedGpu[] = [];
  for (const deviceId of deviceIds) {
    const gpu = await queryIntelGpuDetails(deviceId);
    if (gpu) gpus.push(gpu);
  }
  return gpus;
}

async function listIntelXpuDeviceIds(): Promise<number[]> {
  const output = await $`xpu-smi discovery`.throws(false).text();
  if (!output.trim()) return [];

  return parseXpuSmiDeviceList(output);
}

export function parseXpuSmiDeviceList(text: string): number[] {
  const ids: number[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*\|\s*(\d+)\s*\|/);
    if (match) {
      ids.push(Number(match[1]));
    }
  }
  return ids;
}

async function queryIntelGpuDetails(deviceId: number): Promise<DetectedGpu | null> {
  const output = await $`xpu-smi discovery -d ${deviceId}`.throws(false).text();
  if (!output.trim()) return null;

  return parseXpuSmiDeviceDetails(output, deviceId);
}

export function parseXpuSmiDeviceDetails(text: string, deviceId: number): DetectedGpu | null {
  const name = extractXpuSmiField(text, "Device Name") ?? `Intel GPU ${deviceId}`;
  const vramMb = parseMibValue(extractXpuSmiField(text, "Memory Physical Size"));
  // xpu-smi's UUID can be built from the PCI device id alone, so identical cards may share it.
  return {
    vendor: "intel",
    name,
    vramMb,
    index: deviceId,
    ...pciBusIdField(extractXpuSmiField(text, "PCI BDF Address")),
  };
}

function parseMibValue(value: string | null): number {
  if (!value) return 0;
  const match = value.match(/([\d.]+)\s*MiB/i);
  return match ? Math.floor(Number(match[1])) : 0;
}

function extractXpuSmiField(text: string, fieldName: string): string | null {
  for (const line of text.split("\n")) {
    const cell = line.split("|").map((s) => s.trim()).find((part) => part.startsWith(`${fieldName}:`));
    if (cell) {
      return cell.slice(fieldName.length + 1).trim() || null;
    }
  }
  return null;
}

// ─── Machine identity (DMI) ─────────────────────────────────────────────────

const DMI_PRODUCT_NAME_PATH = "/sys/class/dmi/id/product_name";

/** Vendor placeholder strings that firmware ships instead of a real product name. */
const DMI_PLACEHOLDER_NAMES = [
  "to be filled by o.e.m.",
  "system product name",
  "default string",
  "not specified",
  "none",
];

export function normalizeDmiProductName(raw: string | null): string | null {
  const name = raw?.trim();
  if (!name) return null;
  if (DMI_PLACEHOLDER_NAMES.includes(name.toLowerCase())) return null;
  return name;
}

/** Reads the hardware model string from DMI (e.g. "Ascent GX10"). Null on non-Linux or placeholder firmware values. */
export async function detectHardwareModel(): Promise<string | null> {
  return normalizeDmiProductName(await readSysfsFile(DMI_PRODUCT_NAME_PATH));
}

/** Returns the operator-assigned node name from env, falling back to the system hostname. */
export function detectNodeName(machineNameEnv: string | undefined): string {
  if (machineNameEnv) return machineNameEnv;
  return hostname();
}

// ─── Aggregate detection ────────────────────────────────────────────────────

async function detectAllGpus(): Promise<DetectedGpu[]> {
  const [nvidia, amd, intel] = await Promise.all([
    detectNvidiaGpus(),
    detectAmdGpus(),
    detectIntelGpus(),
  ]);

  return [...nvidia, ...amd, ...intel];
}


export function classifyCapacitySource(gpus: DetectedGpu[]): CapacitySource {
  if (gpus.length === 0) return "system-ram";

  const vendors = new Set(gpus.map((g) => g.vendor));

  if (vendors.size > 1) return "mixed";
  if (vendors.has("nvidia")) return "nvidia";
  if (vendors.has("amd")) return "amd";
  if (vendors.has("intel")) return "intel";

  return "system-ram";
}

// ─── Public API ─────────────────────────────────────────────────────────────

const USABLE_RAM_FRACTION = 0.9;

const usableRamGb = (systemRamMb: number) =>
  systemRamMb > 0 ? mbToGb(systemRamMb * USABLE_RAM_FRACTION) : undefined;

export function buildHardwareProfile(gpus: DetectedGpu[], systemRamMb: number): HardwareProfile {
  const gpuCount = gpus.length;
  const totalVramMb = gpus.reduce((sum, gpu) => sum + gpu.vramMb, 0);

  if (gpuCount > 0 && totalVramMb > 0) {
    return {
      gpus,
      gpuCount,
      detectedCapacityGb: mbToGb(totalVramMb),
      physicalCapacityGb: mbToGb(totalVramMb),
      systemRamMb,
      hostMemoryGb: usableRamGb(systemRamMb),
      source: classifyCapacitySource(gpus),
    };
  }

  if (gpuCount > 0 && totalVramMb === 0) {
    log.warn({ gpuCount }, "GPUs detected but no VRAM reported, assuming unified memory, using system RAM as capacity");
    return {
      gpus,
      gpuCount,
      detectedCapacityGb: mbToGb(Math.floor(systemRamMb * USABLE_RAM_FRACTION)),
      physicalCapacityGb: mbToGb(systemRamMb),
      systemRamMb,
      hostMemoryGb: usableRamGb(systemRamMb),
      source: "unified-memory",
    };
  }

  log.warn("No GPUs detected, falling back to system RAM for capacity estimation (CPU-only mode)");
  return {
    gpus: [],
    gpuCount: 0,
    detectedCapacityGb: mbToGb(systemRamMb),
    physicalCapacityGb: mbToGb(systemRamMb),
    systemRamMb,
    hostMemoryGb: usableRamGb(systemRamMb),
    source: "system-ram",
  };
}

export function cardCapacityGib(
  profile: Pick<HardwareProfile, "gpus" | "systemRamMb">,
  cards: readonly number[] = [0],
): number {
  if (cards.length === 0) {
    throw new Error("An instance runs on at least one card");
  }
  const cardMb = cards.map((card) => {
    const gpu = profile.gpus[card];
    if (!gpu) {
      throw new Error(`No GPU at index ${card}`);
    }
    return gpu.vramMb > 0 ? gpu.vramMb : profile.systemRamMb;
  });
  return Math.min(...cardMb) / 1024;
}

// macOS caps GPU-wired memory at about 2/3 of RAM up to 36 GiB and 3/4 above, unless the operator raised it.
const APPLE_DEFAULT_LIMIT_THRESHOLD_MB = 36 * 1024;

function appleDefaultGpuLimitMb(systemRamMb: number): number {
  return Math.floor(systemRamMb * (systemRamMb > APPLE_DEFAULT_LIMIT_THRESHOLD_MB ? 3 / 4 : 2 / 3));
}

export function buildAppleSiliconProfile(systemRamMb: number, wiredLimitMb: number): HardwareProfile {
  const gpuLimitMb = wiredLimitMb > 0 ? Math.min(wiredLimitMb, systemRamMb) : appleDefaultGpuLimitMb(systemRamMb);
  return {
    gpus: [],
    gpuCount: 0,
    detectedCapacityGb: mbToGb(gpuLimitMb),
    physicalCapacityGb: mbToGb(systemRamMb),
    systemRamMb,
    hostMemoryGb: usableRamGb(systemRamMb),
    source: "unified-memory",
  };
}

async function readAppleGpuWiredLimitMb(): Promise<number> {
  const result = await $`sysctl -n iogpu.wired_limit_mb`.quiet().nothrow();
  const limit = Number.parseInt(result.stdout.toString().trim(), 10);
  return result.exitCode === 0 && Number.isFinite(limit) ? limit : 0;
}

export async function detectHardwareProfile(): Promise<HardwareProfile> {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return buildAppleSiliconProfile(getSystemRamMb(), await readAppleGpuWiredLimitMb());
  }
  const gpus = await detectAllGpus();
  return buildHardwareProfile(gpus, getSystemRamMb());
}

