<script lang="ts">
  import type { MeshOverview } from "common-env";
  import type { Coupling } from "common-env/node-coupling";
  import { Maximize, Minus, Plus } from "@lucide/svelte";

  let { mesh, couplings, nodeNames, class: className = "h-[28rem]" }: {
    mesh: MeshOverview;
    couplings: Coupling[];
    nodeNames: Map<string, string>;
    class?: string;
  } = $props();

  type Point = { x: number; y: number };

  const MESH_COLORS = ["var(--color-xinity-purple)", "var(--color-xinity-magenta)", "var(--color-xinity-orange)", "var(--color-success)"];
  const LINK_LENGTH = 150;
  const REPULSION_RANGE = 270;
  const GRAVITY = 0.05;
  const LAYOUT_STEPS = 300;
  const HULL_PADDING = 22;
  const LABEL_MARGIN = 60;
  const MIN_ZOOM = 0.05;
  const MAX_ZOOM = 3;
  const NAME_MIN_ZOOM = 0.45;
  const ADDRESS_MIN_ZOOM = 0.8;

  // Fruchterman-Reingold: nearby nodes push apart, mutual links pull together, and a pull to the centre
  // keeps unlinked groups close, since repulsion ends at REPULSION_RANGE.
  function layout(ids: string[], springs: [string, string][]): Map<string, Point> {
    const points = ids.map((_, i) => {
      const angle = i * 2.4;
      const radius = LINK_LENGTH * 0.6 * Math.sqrt(i + 0.5);
      return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
    });
    const index = new Map(ids.map((id, i) => [id, i]));
    const springIndexes = springs.map(([a, b]) => [index.get(a)!, index.get(b)!] as const);
    for (let step = 0; step < LAYOUT_STEPS; step++) {
      const temperature = LINK_LENGTH * 0.5 * (1 - step / LAYOUT_STEPS);
      const shifts = points.map((p) => ({ x: -p.x * GRAVITY, y: -p.y * GRAVITY }));
      const push = (i: number, j: number, strength: (distance: number) => number) => {
        const dx = points[i]!.x - points[j]!.x;
        const dy = points[i]!.y - points[j]!.y;
        const distance = Math.max(Math.hypot(dx, dy), 1);
        const force = strength(distance) / distance;
        shifts[i]!.x += dx * force;
        shifts[i]!.y += dy * force;
        shifts[j]!.x -= dx * force;
        shifts[j]!.y -= dy * force;
      };
      for (let i = 0; i < points.length; i++) {
        for (let j = i + 1; j < points.length; j++) {
          push(i, j, (distance) => (distance < REPULSION_RANGE ? (LINK_LENGTH * LINK_LENGTH) / distance : 0));
        }
      }
      for (const [i, j] of springIndexes) {
        push(i, j, (distance) => -(distance * distance) / LINK_LENGTH);
      }
      points.forEach((point, i) => {
        const shift = shifts[i]!;
        const length = Math.max(Math.hypot(shift.x, shift.y), 1e-9);
        const move = Math.min(length, temperature) / length;
        point.x += shift.x * move;
        point.y += shift.y * move;
      });
    }
    return new Map(ids.map((id, i) => [id, points[i]!]));
  }

  // Andrew's monotone chain.
  function convexHull(points: Point[]): Point[] {
    const sorted = points.toSorted((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const half = (list: Point[]) => {
      const hull: Point[] = [];
      for (const point of list) {
        while (hull.length >= 2 && cross(hull[hull.length - 2]!, hull[hull.length - 1]!, point) <= 0) {
          hull.pop();
        }
        hull.push(point);
      }
      return hull.slice(0, -1);
    };
    return [...half(sorted), ...half(sorted.toReversed())];
  }

  const cables = $derived(
    couplings.flatMap(({ nodeIds }) => nodeIds.flatMap((a, i) => nodeIds.slice(i + 1).map((b) => [a, b] as [string, string]))),
  );

  const nodes = $derived(
    [...new Map([
      ...cables.flat().map((nodeId) => [nodeId, { nodeId, address: null as string | null }] as const),
      ...mesh.members.map((member) => [member.nodeId, member] as const),
    ]).values()].toSorted((a, b) => a.nodeId.localeCompare(b.nodeId)),
  );

  const positions = $derived(
    layout(
      nodes.map(({ nodeId }) => nodeId),
      [...mesh.links.filter(({ mutual }) => mutual).map(({ nodeIds }) => nodeIds as [string, string]), ...cables],
    ),
  );

  const hulls = $derived(
    mesh.meshes.map(({ nodeIds }, i) => ({
      color: MESH_COLORS[i % MESH_COLORS.length]!,
      path: convexHull(nodeIds.map((id) => positions.get(id)!)).map(({ x, y }) => `${x},${y}`).join(" "),
      names: nodeIds.map((id) => nodeNames.get(id) ?? id),
    })),
  );

  const hasOneSidedLinks = $derived(mesh.links.some(({ mutual }) => !mutual));

  let width = $state(0);
  let height = $state(0);
  let view = $state({ x: 0, y: 0, zoom: 1 });
  let fittedTopology = "";

  function fit() {
    const points = [...positions.values()];
    const minX = Math.min(...points.map(({ x }) => x)) - LABEL_MARGIN;
    const maxX = Math.max(...points.map(({ x }) => x)) + LABEL_MARGIN;
    const minY = Math.min(...points.map(({ y }) => y)) - LABEL_MARGIN;
    const maxY = Math.max(...points.map(({ y }) => y)) + LABEL_MARGIN;
    const zoom = Math.min(1, width / (maxX - minX), height / (maxY - minY));
    view = { zoom, x: width / 2 - ((minX + maxX) / 2) * zoom, y: height / 2 - ((minY + maxY) / 2) * zoom };
  }

  function zoomAt(screenX: number, screenY: number, factor: number) {
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.zoom * factor));
    const scale = zoom / view.zoom;
    view = { zoom, x: screenX - (screenX - view.x) * scale, y: screenY - (screenY - view.y) * scale };
  }

  $effect(() => {
    const topology = JSON.stringify([nodes.map(({ nodeId }) => nodeId), mesh.links, cables]);
    if (width > 0 && topology !== fittedTopology) {
      fittedTopology = topology;
      fit();
    }
  });

  function panAndZoom(svg: SVGSVGElement) {
    let dragStart: Point | null = null;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.002));
    };
    const onPointerDown = (event: PointerEvent) => {
      dragStart = { x: event.clientX - view.x, y: event.clientY - view.y };
      svg.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (dragStart) {
        view = { ...view, x: event.clientX - dragStart.x, y: event.clientY - dragStart.y };
      }
    };
    const onPointerUp = () => {
      dragStart = null;
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    svg.addEventListener("pointerdown", onPointerDown);
    svg.addEventListener("pointermove", onPointerMove);
    svg.addEventListener("pointerup", onPointerUp);
    return () => {
      svg.removeEventListener("wheel", onWheel);
      svg.removeEventListener("pointerdown", onPointerDown);
      svg.removeEventListener("pointermove", onPointerMove);
      svg.removeEventListener("pointerup", onPointerUp);
    };
  }
</script>

<div class="relative w-full {className} rounded-md border border-border overflow-hidden" bind:clientWidth={width} bind:clientHeight={height}>
  <svg class="size-full cursor-grab active:cursor-grabbing touch-none select-none" role="img" aria-label="Mesh network graph" {@attach panAndZoom}>
    <g transform="translate({view.x} {view.y}) scale({view.zoom})">
      {#each hulls as hull}
        <polygon
          points={hull.path}
          fill={hull.color}
          stroke={hull.color}
          stroke-width={HULL_PADDING * 2}
          stroke-linejoin="round"
          opacity="0.12"
        />
      {/each}
      {#each mesh.links as link}
        {@const [a, b] = link.nodeIds.map((id) => positions.get(id)!)}
        <line
          x1={a!.x}
          y1={a!.y}
          x2={b!.x}
          y2={b!.y}
          class={link.mutual ? "stroke-muted-foreground" : "stroke-warning"}
          stroke-width="1.5"
          stroke-dasharray={link.mutual ? undefined : "5 4"}
          vector-effect="non-scaling-stroke"
        >
          {#if !link.mutual}<title>Reached from one side only</title>{/if}
        </line>
      {/each}
      {#each cables as cable}
        {@const [a, b] = cable.map((id) => positions.get(id)!)}
        <line x1={a!.x} y1={a!.y} x2={b!.x} y2={b!.y} class="stroke-xinity-purple" stroke-width="3.5" vector-effect="non-scaling-stroke">
          <title>Coupled by cable</title>
        </line>
      {/each}
      {#each nodes as node (node.nodeId)}
        {@const point = positions.get(node.nodeId)!}
        {@const name = nodeNames.get(node.nodeId) ?? node.nodeId}
        <g transform="translate({point.x} {point.y})">
          <circle r="7" class="fill-card stroke-foreground" stroke-width="2" vector-effect="non-scaling-stroke">
            <title>{node.address ? `${name} (${node.address})` : name}</title>
          </circle>
          {#if view.zoom >= NAME_MIN_ZOOM}
            <text y="20" text-anchor="middle" class="fill-foreground text-[12px] font-medium">{name}</text>
          {/if}
          {#if node.address && view.zoom >= ADDRESS_MIN_ZOOM}
            <text y="33" text-anchor="middle" class="fill-muted-foreground text-[10px]">{node.address}</text>
          {/if}
        </g>
      {/each}
    </g>
  </svg>
  <div class="absolute bottom-2 left-2 flex flex-col rounded-md border border-border bg-card shadow-sm">
    <button class="p-1.5 cursor-pointer hover:bg-muted" title="Zoom in" onclick={() => zoomAt(width / 2, height / 2, 1.25)}><Plus class="w-4 h-4" /></button>
    <button class="p-1.5 cursor-pointer hover:bg-muted" title="Zoom out" onclick={() => zoomAt(width / 2, height / 2, 0.8)}><Minus class="w-4 h-4" /></button>
    <button class="p-1.5 cursor-pointer hover:bg-muted" title="Fit to view" onclick={fit}><Maximize class="w-4 h-4" /></button>
  </div>
</div>

<div class="flex flex-wrap gap-x-5 gap-y-1 mt-3 text-xs text-muted-foreground">
  {#each hulls as hull}
    <span class="flex items-center gap-1.5">
      <span class="w-2.5 h-2.5 rounded-sm" style:background-color={hull.color}></span>{hull.names.join(", ")}
    </span>
  {/each}
  {#if cables.length > 0}
    <span class="flex items-center gap-1.5"><span class="w-4 border-t-[3px] border-xinity-purple"></span>coupled by cable</span>
  {/if}
  {#if hasOneSidedLinks}
    <span class="flex items-center gap-1.5"><span class="w-4 border-t-2 border-dashed border-warning"></span>reached from one side only</span>
  {/if}
</div>
