<script lang="ts">
  import type { Snippet } from "svelte";
  import ComputeViews from "./ComputeViews.svelte";

  const { children }: { children: Snippet } = $props();
</script>

<div class="p-6 compact:p-3">
  <h1 class="text-3xl font-bold mb-4 compact:mb-2">Compute</h1>
  <div class="mb-6 compact:mb-3"><ComputeViews /></div>
  {@render children()}
</div>
