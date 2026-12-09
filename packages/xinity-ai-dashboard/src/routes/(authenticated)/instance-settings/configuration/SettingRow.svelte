<script lang="ts">
  import { humanDate } from "$lib/util";
  import { Button } from "$lib/components/ui/button";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import { Badge } from "$lib/components/ui/badge";
  import { RotateCcw, TriangleAlert } from "@lucide/svelte";
  import type { DynamicSettingSummary, Override } from "./dynamic-settings";
  import SettingField from "./SettingField.svelte";

  let { setting, override, value, dirty, busy, notDelegated, warning, onchange, onsave, ondiscard, onclear }: {
    setting: DynamicSettingSummary;
    override: Override | undefined;
    value: string;
    dirty: boolean;
    busy: boolean;
    notDelegated: boolean;
    warning?: string;
    onchange: (value: string) => void;
    onsave: () => void;
    ondiscard: () => void;
    onclear: () => void;
  } = $props();

  const placeholder = $derived.by(() => {
    if (!setting.isSecret) {
      return setting.defaultValue ?? "";
    }
    return override ? "Stored, enter a value to replace it" : "Not set";
  });
</script>

{#snippet field()}
  <SettingField shape={setting} {value} label={setting.key} {placeholder} {onchange} />
{/snippet}

<div
  class="flex flex-col gap-3 border-t border-l-2 px-6 py-4 lg:flex-row lg:items-start lg:gap-6
         {override ? 'border-l-primary' : 'border-l-transparent'}"
>
  <div class="min-w-0 flex-1 space-y-1">
    <div class="flex flex-wrap items-center gap-2">
      <span class="font-mono text-sm font-medium">{setting.key}</span>
      {#each setting.components as component (component)}
        <Badge variant="outline" class="font-normal">{component}</Badge>
      {/each}
      {#if setting.isSecret}
        <Badge variant="secondary" class="font-normal">secret</Badge>
      {/if}
    </div>
    <p class="text-sm text-muted-foreground">{setting.description}</p>
    {#if warning}
      <p class="flex items-start gap-2 text-xs text-amber-600 dark:text-amber-400">
        <TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
        <span>{warning}</span>
      </p>
    {/if}
    {#if notDelegated}
      <p class="text-xs text-warning">
        This dashboard was not started with <code class="font-mono">@dynamic</code> for this setting, so a
        value set here is stored but ignored until it is.
      </p>
    {/if}
    {#if override}
      <p class="text-xs text-muted-foreground">
        Set by {override.updatedBy ?? "an unknown user"} on
        {humanDate(override.updatedAt)}
        {#if override.digest}
          <span class="font-mono" title="Fingerprint of the stored value, so you can tell it apart from another without revealing either">
            &middot; {override.digest}
          </span>
        {/if}
      </p>
    {:else}
      <Tooltip.Provider>
        <Tooltip.Root>
          <Tooltip.Trigger>
            <span class="text-xs text-muted-foreground underline decoration-dotted">
              Declared default
            </span>
          </Tooltip.Trigger>
          <Tooltip.Content>
            A component started with a fallback of its own runs that instead, and this page
            cannot see it.
          </Tooltip.Content>
        </Tooltip.Root>
      </Tooltip.Provider>
    {/if}
    {#if setting.kind === "list"}
      <div class="max-w-xl pt-2">
        {@render field()}
      </div>
    {/if}
  </div>

  <div class="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
    {#if setting.kind !== "list"}
      {@render field()}
    {/if}

    {#if dirty}
      <Button size="sm" disabled={busy} onclick={onsave}>Save</Button>
      <Button size="sm" variant="ghost" disabled={busy} onclick={ondiscard}>Cancel</Button>
    {:else if override}
      <Button size="sm" variant="ghost" disabled={busy} onclick={onclear}>
        <RotateCcw class="size-4" />
        Clear
      </Button>
    {/if}
  </div>
</div>
