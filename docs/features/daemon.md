# Daemon

The daemon runs on each GPU node in the cluster. It manages model installation, reports hardware state, and exposes a local proxy that the gateway routes requests through.

For configuration, development setup, and the run-model script, see the [daemon README](../../packages/xinity-ai-daemon/README.md). For deployment, see the [CLI deployment guide](../../deployment/cli/README.md) or the [NixOS deployment guide](../../deployment/nixos/README.md).

## GPU Auto-Detection

On startup, the daemon detects available GPU hardware:

| Vendor | Detection method |
|---|---|
| **NVIDIA** | `nvidia-smi` (GPU name, VRAM per card) |
| **AMD** | Sysfs (`/sys/class/drm`), fallback to `rocm-smi` |
| **Intel** | `xpu-smi discovery` |

Unified memory systems (e.g., DGX Spark) are detected when GPUs report zero VRAM, allocating 90% of system RAM as usable capacity. When no GPUs are found at all, system RAM is used as the capacity figure for CPU-only inference.

On Apple Silicon Macs, memory is shared between CPU and GPU, but macOS only lets the GPU use part of it. The daemon reports that limit as the node's capacity: about 2/3 of RAM on Macs with up to 36 GB, about 3/4 above that, or the value of `iogpu.wired_limit_mb` if you raised it. On an Intel Mac, Ollama runs on the CPU and the capacity is the system RAM. A Mac node serves Ollama models only, see the [daemon README](../../packages/xinity-ai-daemon/README.md#macos).

The detected hardware profile is sent to the tether at registration (which writes it to the database) and visible on the [dashboard's Compute page](dashboard.md#compute-dashboard).

The daemon also detects RDMA-capable network links to other nodes, see [Node Coupling](node-coupling.md).

## Model Installation

The daemon receives deployment instructions from the tether via a persistent SSE connection. When the dashboard creates or modifies a deployment, a PostgreSQL trigger notifies the tether, which pushes the updated desired state to the daemon immediately. A periodic resync (default: every 5 minutes) acts as a safety net.

### Ollama

Models are pulled from the Ollama registry with progress tracking (debounced to 15-second updates). Up to 2 concurrent pull/delete operations.

**The daemon deletes every model in its Ollama instance that is not deployed to the node**, including models it never pulled. Ollama loads any model it holds on request, so an undeployed model could take GPU memory the scheduler has already given to deployed models. Give Xinity an Ollama instance of its own, see the [daemon README](../../packages/xinity-ai-daemon/README.md#ollama-driver).

### vLLM

The installation flow: download weights from HuggingFace (resumable, with file filtering), start the server, poll health (default timeout: 1 hour), then run a warmup request.

Each installation runs within the memory the scheduler charged it, a share of its cards and a share of host memory. The host share is a hard limit without swap, with room for the extra memory a model holds while it loads. An installation that exceeds it is stopped and reported as over its host memory budget, and one that uses more than 90% of it shows a warning in its status. Before a start, the daemon checks that the node has the memory free. If it is not free yet, for example because another installation is still loading, the installation stays installing with a status naming what it needs and what is free, and starts once that memory is free. An installation that cannot fit next to the ones already running on the node fails with that reason.

**Two backends** are available:

| Backend | How it works |
|---|---|
| `docker` (default) | Runs in containers on an egress-blocked network. Requires `VLLM_DOCKER_IMAGE`, which accepts any vLLM image. For DGX Spark and other GB10 devices, `timothystewart6/vllm-gb10:v0.31.0-gb10.1` is a recommended choice. Image models need an image that includes vllm-omni, for example `vllm/vllm-omni:v0.34.0`. |
| `systemd` | Manages `vllm-driver@{id}.service` template units. Uses `VLLM_PATH` if set, otherwise falls back to `/usr/bin/vllm`. |

The Docker backend blocks all outbound internet from the inference process (IP masquerade disabled, `HF_HUB_OFFLINE=1`). Models are pre-downloaded by the daemon outside the container.

NVIDIA GPUs are supported. AMD and Intel GPUs are experimental and not thoroughly tested.

Failed processes are restarted up to 3 times (configurable). Fatal log patterns (GPU OOM, CUDA errors, etc.) trigger immediate failure without retries.

## Cache Eviction

Before downloading a new model, the daemon checks disk space and evicts orphaned model caches oldest-first. Caches with active installations or belonging to the model being downloaded are never evicted.

## GPU Metrics

For NVIDIA GPUs, the daemon samples telemetry every 20 seconds (configurable): compute utilization, memory utilization, temperature, power draw (measured or estimated from TDP curves), cumulative energy consumption, ECC errors, and throttling state. AMD and Intel telemetry is not yet implemented.

These metrics power the [Compute dashboard](dashboard.md#compute-dashboard) and are exposed via [Prometheus](monitoring.md).

## Node State

The daemon sends its registration (capacity, GPU details, supported drivers and versions, hostname, and port) to the tether, which upserts the node record in the database. The `CIDR_PREFIX` setting controls which network interface is advertised in multi-homed setups. On disconnect, the tether marks the node as offline.

**Warning:** the dashboard's deployment sync service treats an offline node as unavailable and, within one sync cycle (on its 5-minute timer, or immediately if triggered by another deployment change), soft-deletes any `modelInstallation` row on it for which another available node exists that could take over (matching driver, capacity, version, platform, and features). Installations with no such reassignment target are left in place. Stopping a daemon for routine maintenance can therefore orphan installations whenever capacity exists elsewhere to reassign them; patch or restart the daemon in place rather than stopping it, unless you intend for its reassignable installations to move.

## Mesh

The mesh is optional and off by default. A daemon takes part only when `MESH_NETWORK` is set on its machine, and without it nothing in this section applies to that machine.

Machines that share a private network, such as a VPN or a dedicated LAN, can join a mesh on it. Set `MESH_NETWORK` to the interface name or the IPv4 range of that network on each machine that should take part.

Each member must accept TCP connections on `MESH_PROBE_PORT` (29401 unless changed) from the others over that network. Allow it in the host's firewall for the mesh network only. On NixOS, `meshOpenFirewall` does this for an interface name.

Each member reports its address on the network. The tether tells every member which others to expect, and the members check that they reach each other directly, again and again while they run. Machines that all reach each other form a mesh, and one machine can be part of several meshes.

The **Mesh** view of the [Compute page](dashboard.md#compute-dashboard) draws every member and the links between them, with a colored outline around each mesh. A link only one of its two machines reaches is drawn dashed, often a firewall that lets traffic through in one direction only. Machines [coupled](node-coupling.md) by cable show in the same view.

**Warning:** once a machine joins the mesh, traffic between it and the other members is neither authenticated nor encrypted. Engines serving a model across nodes trust whatever arrives on their ports, so anyone who can reach them can run code on the machine. Only name a network nobody else can reach. The configuration menu shows this warning next to the setting, and the Mesh view repeats it once.

## Run-Model Script

A standalone script for testing models locally without a full cluster. Supports `--plan` (dry run), `--start`, `--download`, and `--stop`. See the [daemon README](../../packages/xinity-ai-daemon/README.md#run-model-script) for usage.
