<script lang="ts">
  import type { LicenseSummary } from "$lib/server/license";
  import { formatGb } from "$lib/util";

  let { license, totalVramGb = 0 }: { license: LicenseSummary; totalVramGb?: number } = $props();

  let dismissed = $state(false);
  let vramDismissed = $state(false);

  const showExpiry = $derived(!dismissed && license.expired && license.inGracePeriod);
  const showVram = $derived(!vramDismissed && totalVramGb > license.maxVramGb);
</script>

{#if license.originMismatch || license.instanceMismatch}
  <div
    class="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive mx-4 mt-4"
    role="status"
    aria-live="polite"
  >
    <p class="font-semibold">
      License key doesn't match this {license.originMismatch ? "origin" : "instance"}. Running in free tier.
    </p>
    <p class="mt-1 text-destructive">
      {#if license.originMismatch}
        The dashboard's <code class="rounded bg-destructive/15 px-1 py-0.5 font-mono text-xs">ORIGIN</code> does not match any origin in your license key.
        Update <code class="rounded bg-destructive/15 px-1 py-0.5 font-mono text-xs">ORIGIN</code> to match the licensed URL, or contact Xinity to update your license key.
      {:else}
        Your license key was issued for a different deployment instance. Contact Xinity to reissue the key for this deployment.
      {/if}
      Check your server logs for details.
    </p>
  </div>
{/if}

<!-- In the page flow, so the notices never cover the controls at the top of a page. -->
{#if showExpiry || showVram}
  <div class="mx-4 mt-4 flex flex-col items-start gap-2">
    {#if showExpiry}
      <div
        class="flex items-center gap-2 rounded-full border border-warning/40 bg-tinted-warning px-3 py-1 text-xs font-semibold text-warning shadow-sm"
        aria-live="polite"
      >
        <span class="h-2 w-2 rounded-full bg-warning"></span>
        <span>License expired: enterprise features will be disabled soon</span>
        <button
          class="ml-1 cursor-pointer rounded-full border border-warning/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          type="button"
          onclick={() => { dismissed = true; }}
        >
          Dismiss
        </button>
      </div>
    {/if}
  
    {#if showVram}
      <div
        class="flex items-center gap-2 rounded-lg border border-warning/40 bg-tinted-warning px-3 py-2 text-xs font-medium text-warning"
        aria-live="polite"
      >
        <span class="h-2 w-2 shrink-0 rounded-full bg-warning"></span>
        <span>
          {formatGb(totalVramGb)} of VRAM detected across your instances but your license allows {formatGb(license.maxVramGb)}. Additional replicas will not be scheduled until you upgrade. Existing deployments are unaffected.
          <a href="https://xinity.ai/xinity-pricing" target="_blank" rel="noopener noreferrer" class="underline hover:text-foreground">Upgrade</a> to use all capacity.
        </span>
        <button
          class="ml-1 shrink-0 cursor-pointer rounded-full border border-warning/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          type="button"
          onclick={() => { vramDismissed = true; }}
        >
          Dismiss
        </button>
      </div>
    {/if}
  </div>
{/if}
