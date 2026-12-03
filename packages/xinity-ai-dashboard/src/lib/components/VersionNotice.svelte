<script lang="ts">
  type Versioning = {
    minorUpdate: boolean;
    majorUpdate: boolean;
    newestVersion: string;
    currentVersion: string;
  };

  let { versioning }: { versioning: Promise<Versioning> } = $props();

  let dismissed = $state(false);

  function dismiss() {
    dismissed = true;
  }

  function stopClickPropagation(event: MouseEvent) {
    event.stopPropagation();
  }
</script>

{#await versioning then v}
  {#if !dismissed && (v.majorUpdate || v.minorUpdate)}
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    {#if v.majorUpdate}
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-6"
        role="dialog"
        aria-modal="true"
        aria-label="Major update available"
        onclick={dismiss}
      >
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="relative w-full max-w-2xl rounded-xl border border-destructive/30 bg-card p-8 shadow-2xl"
          onclick={stopClickPropagation}
        >
          <button
            class="absolute right-4 top-4 cursor-pointer rounded-full border px-3 py-1 text-xs font-semibold text-muted-foreground hover:bg-muted"
            onclick={dismiss}
            type="button"
          >
            Dismiss
          </button>
          <div class="flex items-center gap-3">
            <div class="rounded-full bg-destructive/15 p-3 text-destructive">
              <svg
                viewBox="0 0 24 24"
                class="h-6 w-6"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 9v4"></path>
                <path d="M12 17h.01"></path>
                <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
              </svg>
            </div>
            <div>
              <p class="text-sm font-semibold uppercase tracking-wide text-destructive">
                Major update available
              </p>
              <h2 class="mt-1 text-2xl font-semibold text-foreground">
                Please update to continue smoothly
              </h2>
            </div>
          </div>
          <p class="mt-4 text-muted-foreground">
            You are running v{v.currentVersion}. The latest version is v{v.newestVersion}.
          </p>
          <div class="mt-6 flex flex-wrap items-center gap-3">
            <button
              class="cursor-pointer rounded-lg bg-destructive px-4 py-2 text-sm font-semibold text-white hover:bg-destructive/90 dark:bg-destructive/60"
              type="button"
              onclick={dismiss}
            >
              Update later
            </button>
            <button
              class="cursor-pointer rounded-lg border px-4 py-2 text-sm font-semibold text-foreground hover:bg-muted"
              type="button"
              onclick={dismiss}
            >
              Dismiss
            </button>
          </div>
        </div>
      </div>
    {:else}
      <div class="fixed right-4 top-4 z-40">
        <div
          class="flex items-center gap-2 rounded-full border border-warning/40 bg-tinted-warning px-3 py-1 text-xs font-semibold text-warning shadow-sm"
          aria-live="polite"
          title={`Current v${v.currentVersion} • Latest v${v.newestVersion}`}
        >
          <span class="h-2 w-2 rounded-full bg-warning"></span>
          <span>Update available</span>
          <span class="opacity-70">v{v.currentVersion}</span>
          <button
            class="ml-1 cursor-pointer rounded-full border border-warning/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
            type="button"
            onclick={dismiss}
          >
            Dismiss
          </button>
        </div>
      </div>
    {/if}
  {/if}
{/await}
