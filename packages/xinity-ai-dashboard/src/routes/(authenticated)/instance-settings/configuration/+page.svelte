<script lang="ts">
  import { onMount } from "svelte";
  import { orpc } from "$lib/orpc/orpc-client";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import * as Card from "$lib/components/ui/card";
  import { Search } from "@lucide/svelte";
  import { toastState } from "$lib/state/toast.svelte";
  import type { DynamicGroupSummary, DynamicSettingSummary, Override } from "./dynamic-settings";
  import SettingRow from "./SettingRow.svelte";
  import SettingGroupCard from "./SettingGroupCard.svelte";

  let settings = $state<DynamicSettingSummary[]>([]);
  let groups = $state<DynamicGroupSummary[]>([]);
  let groupDrafts = $state<Record<string, Record<string, string>>>({});
  let notDelegatedHere = $state<Set<string>>(new Set());
  let overrides = $state<Record<string, Override>>({});
  let drafts = $state<Record<string, string>>({});
  let busy = $state<string | null>(null);
  let query = $state("");
  let onlyManaged = $state(false);

  function isGroupManaged(group: DynamicGroupSummary): boolean {
    return group.members.every((member) => overrides[member.key]);
  }

  const managedCount = $derived(
    settings.filter((setting) => overrides[setting.key]).length + groups.filter(isGroupManaged).length,
  );

  const needle = $derived(query.trim().toLowerCase());

  const visible = $derived.by(() => settings.filter((setting) => {
    if (onlyManaged && !overrides[setting.key]) {
      return false;
    }
    return !needle || `${setting.key} ${setting.description}`.toLowerCase().includes(needle);
  }));

  const visibleGroups = $derived.by(() => groups.filter((group) => {
    if (onlyManaged && !isGroupManaged(group)) {
      return false;
    }
    const haystack = [group.title, group.description, ...group.members.map((member) => member.key)];
    return !needle || haystack.join(" ").toLowerCase().includes(needle);
  }));

  /** Sections and groups in one ordered stream, so a group is not stranded below the filter. */
  const blocks = $derived.by(() => {
    const bySection = new Map<string, DynamicSettingSummary[]>();
    for (const setting of visible) {
      const name = setting.group ?? "General";
      bySection.set(name, [...(bySection.get(name) ?? []), setting]);
    }

    return [
      ...[...bySection.entries()].map(([name, items]) => ({ kind: "section" as const, name, items })),
      ...visibleGroups.map((group) => ({ kind: "group" as const, name: group.title, group })),
    ].sort((a, b) => a.name.localeCompare(b.name));
  });

  async function refresh() {
    const { data } = await orpc.dynamicConfig.list({});
    if (!data) {
      return;
    }
    settings = data.settings;
    groups = data.groups;
    notDelegatedHere = new Set(data.notDelegatedHere);
    overrides = Object.fromEntries(data.overrides.map((override) => [override.key, {
      value: override.value,
      digest: override.digest,
      updatedBy: override.updatedBy,
      updatedAt: String(override.updatedAt),
    }]));
    drafts = {};
    // A secret is never read back, so its box always starts blank and has to be retyped to save.
    groupDrafts = Object.fromEntries(groups.map((group) => [
      group.id,
      Object.fromEntries(group.members.map((member) => [
        member.key,
        member.isSecret ? "" : overrides[member.key]?.value ?? "",
      ])),
    ]));
  }

  async function submit(id: string, request: () => Promise<{ error: { message: string } | null }>, success: string) {
    busy = id;
    const { error } = await request();
    busy = null;
    if (error) {
      toastState.add(error.message, "error");
      return;
    }
    toastState.add(success, "success");
    await refresh();
  }

  const saveSetting = (setting: DynamicSettingSummary) => submit(
    setting.key,
    () => orpc.dynamicConfig.set({ key: setting.key, value: draftOf(setting) }),
    `${setting.key} is now managed from here`,
  );

  const clearSetting = (setting: DynamicSettingSummary) => submit(
    setting.key,
    () => orpc.dynamicConfig.clear({ key: setting.key }),
    `${setting.key} returned to each component's own value`,
  );

  const saveGroup = (group: DynamicGroupSummary) => submit(
    group.id,
    () => orpc.dynamicConfig.setGroup({ id: group.id, values: groupDrafts[group.id] ?? {} }),
    `${group.title} is now managed from here`,
  );

  const clearGroup = (group: DynamicGroupSummary) => submit(
    group.id,
    () => orpc.dynamicConfig.clearGroup({ id: group.id }),
    `${group.title} returned to each component's own value`,
  );

  function setGroupDraft(group: DynamicGroupSummary, key: string, value: string) {
    groupDrafts = { ...groupDrafts, [group.id]: { ...groupDrafts[group.id], [key]: value } };
  }

  /** What the field shows when untouched: the managed value, or the value the schema declares. */
  function settledValue(setting: DynamicSettingSummary): string {
    if (setting.isSecret) {
      return "";
    }
    return overrides[setting.key]?.value ?? setting.defaultValue ?? "";
  }

  function draftOf(setting: DynamicSettingSummary): string {
    return drafts[setting.key] ?? settledValue(setting);
  }

  function edited(setting: DynamicSettingSummary): boolean {
    return drafts[setting.key] !== undefined && drafts[setting.key] !== settledValue(setting);
  }

  function discard(key: string) {
    const { [key]: _dropped, ...rest } = drafts;
    drafts = rest;
  }

  function warningFor(setting: DynamicSettingSummary): string | undefined {
    if (setting.key === "EGRESS_POLICY" && draftOf(setting) === "off" && overrides.WEB_SEARCH_PROVIDER) {
      return "A web search provider is configured, but egress is off, so requests that use web search or deep research fail.";
    }
    return undefined;
  }

  onMount(refresh);
</script>

<svelte:head>
  <title>Configuration</title>
</svelte:head>

<div class="space-y-4">
  <Card.Root>
    <Card.Header>
      <Card.Title>Configuration</Card.Title>
      <Card.Description>
        Settings a component can take from here instead of its own environment file, and only when it
        was started with <code class="font-mono">@dynamic</code> for that setting. Clearing one returns
        every component to the value it was configured with, which may differ between hosts.
      </Card.Description>
    </Card.Header>
  </Card.Root>

  <div class="flex flex-wrap items-center gap-2">
    <div class="relative min-w-56 flex-1">
      <Search class="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input class="pl-8" placeholder="Filter settings" bind:value={query} />
    </div>
    <div class="flex items-center gap-1">
      <Button variant={onlyManaged ? "outline" : "secondary"} size="sm" onclick={() => (onlyManaged = false)}>
        All {settings.length + groups.length}
      </Button>
      <Button variant={onlyManaged ? "secondary" : "outline"} size="sm" onclick={() => (onlyManaged = true)}>
        Managed here {managedCount}
      </Button>
    </div>
  </div>

  {#each blocks as block (`${block.kind}:${block.name}`)}
    {#if block.kind === "section"}
      <Card.Root>
        <Card.Header class="pb-2">
          <Card.Title class="text-base">{block.name}</Card.Title>
        </Card.Header>
        <Card.Content class="p-0">
          {#each block.items as setting (setting.key)}
            <SettingRow
              {setting}
              override={overrides[setting.key]}
              value={draftOf(setting)}
              dirty={edited(setting)}
              busy={busy === setting.key}
              notDelegated={notDelegatedHere.has(setting.key)}
              warning={warningFor(setting)}
              onchange={(value) => (drafts[setting.key] = value)}
              onsave={() => saveSetting(setting)}
              ondiscard={() => discard(setting.key)}
              onclear={() => clearSetting(setting)}
            />
          {/each}
        </Card.Content>
      </Card.Root>
    {:else}
      {@const group = block.group}
      <SettingGroupCard
        {group}
        {overrides}
        values={groupDrafts[group.id] ?? {}}
        busy={busy === group.id}
        onchange={(key, value) => setGroupDraft(group, key, value)}
        onsave={() => saveGroup(group)}
        onclear={() => clearGroup(group)}
      />
    {/if}
  {/each}

  {#if settings.length + groups.length === 0}
    <p class="text-sm text-muted-foreground">No settings are declared as dashboard-managed.</p>
  {:else if blocks.length === 0}
    <p class="text-sm text-muted-foreground">Nothing matches that filter.</p>
  {/if}
</div>
