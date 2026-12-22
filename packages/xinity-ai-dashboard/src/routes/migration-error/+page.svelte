<script lang="ts">
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import Database from "@lucide/svelte/icons/database";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const state = $derived(data.migrationState);
  const newer = $derived(state.status === "newer");
  const title = $derived(newer ? "Database From a Newer Version" : "Database Migration Required");
</script>

<svelte:head>
  <title>{title}</title>
</svelte:head>

<div class="flex items-center justify-center min-h-screen px-4 bg-muted">
  <div class="w-full max-w-lg p-8 space-y-6 bg-card shadow-lg rounded-2xl">
    <div class="flex flex-col items-center gap-3 text-center">
      <div class="flex items-center justify-center w-14 h-14 rounded-full bg-warning/15">
        <TriangleAlert class="w-7 h-7 text-warning" />
      </div>
      <h1 class="text-xl font-bold text-foreground">{title}</h1>
      <p class="text-muted-foreground">
        {#if newer}
          The database was migrated by a newer Xinity version than this dashboard.
          This usually means the dashboard was rolled back after an update.
        {:else}
          The dashboard detected that the database schema is not up to date.
          This usually indicates a misconfiguration or that migrations were not applied after an update.
        {/if}
      </p>
    </div>

    <div class="p-4 rounded-lg bg-muted/50 border border-border space-y-2">
      <div class="flex items-center gap-2 text-sm font-medium text-foreground">
        <Database class="w-4 h-4" />
        <span>Migration Status</span>
      </div>
      {#if state.status === "pending"}
        <p class="text-sm text-muted-foreground">
          <span class="font-semibold text-warning">{state.applied}</span> of
          <span class="font-semibold">{state.expected}</span> migrations applied,
          <span class="font-semibold text-destructive">{state.expected - state.applied}</span> pending.
        </p>
      {:else if state.status === "newer"}
        <p class="text-sm text-muted-foreground">
          <span class="font-semibold text-destructive">{state.applied}</span> migrations applied,
          this version knows <span class="font-semibold">{state.expected}</span>.
        </p>
      {:else if state.status === "no_table"}
        <p class="text-sm text-muted-foreground">
          The migrations table was not found. The database has not been initialized.
        </p>
      {:else if state.status === "error"}
        <p class="text-sm text-muted-foreground">
          Could not verify migration state:
        </p>
        <pre class="text-xs text-destructive bg-destructive/10 p-2 rounded overflow-x-auto">{state.message}</pre>
      {/if}
    </div>

    <div class="space-y-3">
      <h2 class="text-sm font-semibold text-foreground">How to fix this</h2>
      {#if newer}
        <p class="text-sm text-muted-foreground">
          Run the Xinity version the database was migrated by, or restore a backup of the database taken before it.
        </p>
      {:else}
        <ol class="text-sm text-muted-foreground list-decimal list-inside space-y-1.5">
          <li>
            Apply pending migrations:
            <code class="px-1.5 py-0.5 rounded bg-muted text-foreground text-xs">xinity up db</code>
            or manually with
            <code class="px-1.5 py-0.5 rounded bg-muted text-foreground text-xs">cd packages/common-db && bun run migrate</code>
          </li>
          <li>Wait a moment. The dashboard checks again every few seconds and restarts on its own once the migrations are applied.</li>
        </ol>
      {/if}
    </div>

    <p class="text-xs text-muted-foreground text-center">
      If this page stays, reload it in a minute. The dashboard restarts periodically to check again.
    </p>
  </div>
</div>
