<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import * as Card from "$lib/components/ui/card";
  import { Badge } from "$lib/components/ui/badge";
  import { RotateCcw, TriangleAlert } from "@lucide/svelte";
  import type { DynamicGroupSummary, Override } from "./dynamic-settings";
  import SettingField from "./SettingField.svelte";

  let { group, overrides, values, busy, onchange, onsave, onclear }: {
    group: DynamicGroupSummary;
    overrides: Record<string, Override>;
    values: Record<string, string>;
    busy: boolean;
    onchange: (key: string, value: string) => void;
    onsave: () => void;
    onclear: () => void;
  } = $props();

  const managed = $derived(group.members.every((member) => overrides[member.key]));
</script>

<Card.Root>
  <Card.Header class="pb-2">
    <Card.Title class="text-base">{group.title}</Card.Title>
    <Card.Description>
      {group.description}
      These are saved together, because neither is valid without the other.
    </Card.Description>
    {#if group.warning}
      <p class="flex items-start gap-2 text-xs text-warning">
        <TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
        <span>{group.warning}</span>
      </p>
    {/if}
  </Card.Header>
  <Card.Content class="space-y-3 border-l-2 {managed ? 'border-l-primary' : 'border-l-transparent'}">
    {#each group.members as member (member.key)}
      <div class="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
        <div class="min-w-0 sm:w-72">
          <span class="font-mono text-sm font-medium">{member.key}</span>
          {#if member.isSecret}
            <Badge variant="secondary" class="ml-2 font-normal">secret</Badge>
          {/if}
          <p class="text-xs text-muted-foreground">{member.description}</p>
        </div>
        <SettingField
          shape={member}
          value={values[member.key] ?? ""}
          label={member.key}
          placeholder={member.isSecret && overrides[member.key] ? "Stored, enter a value to replace it" : "Not set"}
          onchange={(value) => onchange(member.key, value)}
        />
      </div>
    {/each}

    <div class="flex flex-wrap items-center gap-2 pt-1">
      <Button size="sm" disabled={busy} onclick={onsave}>Save both</Button>
      {#if managed}
        <Button size="sm" variant="ghost" disabled={busy} onclick={onclear}>
          <RotateCcw class="size-4" />
          Clear
        </Button>
        <span class="text-xs text-muted-foreground">Managed from here</span>
      {/if}
    </div>
  </Card.Content>
</Card.Root>
