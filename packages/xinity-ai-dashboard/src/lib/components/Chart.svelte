<script lang="ts">
  import { browser } from "$app/env";
  import { Chart, type ChartConfiguration, registerables, registry } from "chart.js";
  import { onMount } from "svelte";

  let {
    config,
    className = "size-full",
  }: { config: ChartConfiguration; className?: string } = $props();

  if (browser) registry.add(...registerables);

  let canvas: HTMLCanvasElement;
  let chart: Chart | undefined = $state();

  function applyThemeColors() {
    const style = getComputedStyle(document.documentElement);
    Chart.defaults.color = style.getPropertyValue("--muted-foreground").trim();
    Chart.defaults.borderColor = style.getPropertyValue("--border").trim();
  }

  onMount(() => {
    applyThemeColors();
    chart = new Chart(canvas, config);
    chart.render();

    const recolor = () => {
      applyThemeColors();
      chart?.update();
    };
    const themeObserver = new MutationObserver(recolor);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const systemScheme = matchMedia("(prefers-color-scheme: dark)");
    systemScheme.addEventListener("change", recolor);
    return () => {
      themeObserver.disconnect();
      systemScheme.removeEventListener("change", recolor);
    };
  });

  $effect(() => {
    if (browser && canvas && chart) {
      chart.data.labels = config.data.labels;
      chart.data.datasets = config.data.datasets;
      Object.assign(chart.options, config.options);
      chart.update();
    }
  });
</script>

<div class={className}>
  <canvas bind:this={canvas}></canvas>
</div>
