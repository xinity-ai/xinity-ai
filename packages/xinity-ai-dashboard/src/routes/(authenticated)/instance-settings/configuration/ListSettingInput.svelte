<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import { Button } from "$lib/components/ui/button";
  import { Plus, X } from "@lucide/svelte";

  // The value stays the comma-separated string every component reads, so only this editor knows the entries.
  let { value, onchange, label }: { value: string; onchange: (value: string) => void; label: string } = $props();

  let pending = $state("");

  const entries = $derived(splitEntries(value));

  function splitEntries(raw: string): string[] {
    return raw.split(",").map((part) => part.trim()).filter(Boolean);
  }

  function add() {
    const fresh = splitEntries(pending).filter((entry) => !entries.includes(entry));
    pending = "";
    if (fresh.length > 0) {
      onchange([...entries, ...new Set(fresh)].join(","));
    }
  }

  function remove(entry: string) {
    onchange(entries.filter((existing) => existing !== entry).join(","));
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      add();
    }
  }
</script>

<div class="flex w-full flex-col gap-2">
  {#if entries.length === 0}
    <p class="text-sm text-muted-foreground">No entries</p>
  {:else}
    <ul class="flex flex-col divide-y rounded-md border">
      {#each entries as entry (entry)}
        <li class="flex items-center justify-between gap-2 py-1 pr-1 pl-3">
          <span class="truncate font-mono text-sm" title={entry}>{entry}</span>
          <Button size="icon" variant="ghost" class="size-7 shrink-0" aria-label={`Remove ${entry}`} onclick={() => remove(entry)}>
            <X class="size-4" />
          </Button>
        </li>
      {/each}
    </ul>
  {/if}
  <div class="flex gap-2">
    <!-- Committing on blur turns a typed entry into a row before a click on Save is handled, so it is saved too. -->
    <Input class="font-mono" placeholder="Add an entry" aria-label={`Add to ${label}`} bind:value={pending} {onkeydown} onblur={add} />
    <Button variant="outline" disabled={pending.trim() === ""} onclick={add}>
      <Plus class="size-4" />
      Add
    </Button>
  </div>
</div>
