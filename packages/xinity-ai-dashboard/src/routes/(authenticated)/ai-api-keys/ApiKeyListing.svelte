<script lang="ts">
import type { ApiKeyDto } from "$lib/orpc/dtos/api-key.dto";
import type { ApplicationDto } from "$lib/orpc/dtos/application.dto";
import { permissions } from "$lib/state/permissions.svelte";
import { humanDateShort } from "$lib/util";
import { keyBadges } from "./key-badges";

  // shadcn components
  import { Button } from "$lib/components/ui/button";
  import * as Card from "$lib/components/ui/card";
  import { Badge } from "$lib/components/ui/badge";
  import * as Tooltip from "$lib/components/ui/tooltip";

  // Icons
  import { Plus, KeyRound, ChevronDown, ChevronRight, ChevronUp, Info } from "@lucide/svelte";

  const VISIBLE_KEY_COUNT = 10;

  let {
    apiKeys,
    applications,
    showModal = $bindable(false),
    userId,
  }: {
    apiKeys: ApiKeyDto[];
    applications: ApplicationDto[];
    showModal: boolean;
    userId: string;
  } = $props();
  let showOlder = $state({ mine: false, org: false });

  const myKeys = $derived(apiKeys.filter((key) => key.createdByUserId === userId));
  const orgKeys = $derived(apiKeys.filter((key) => key.createdByUserId !== userId));
  const appMap = $derived(new Map(applications.map((app) => [app.id, app.name])));

  function generateNewKey() {
    showModal = true;
  }
</script>

{#snippet keyTable(keys: ApiKeyDto[], section: keyof typeof showOlder)}
  {@const olderCount = Math.max(keys.length - VISIBLE_KEY_COUNT, 0)}
  {@const visibleKeys = showOlder[section] ? keys : keys.slice(0, VISIBLE_KEY_COUNT)}
  <table class="min-w-full">
    <thead class="bg-muted/50">
      <tr>
        <th class="px-6 py-3 compact:px-3 compact:py-1.5 text-xs font-medium tracking-wider text-left text-muted-foreground uppercase">
          Name
        </th>
        <th class="px-6 py-3 compact:px-3 compact:py-1.5 text-xs font-medium tracking-wider text-left text-muted-foreground uppercase">
          API Key
        </th>
        <th class="px-6 py-3 compact:px-3 compact:py-1.5 text-xs font-medium tracking-wider text-left text-muted-foreground uppercase">
          Application
        </th>
        <th class="px-6 py-3 compact:px-3 compact:py-1.5 text-xs font-medium tracking-wider text-left text-muted-foreground uppercase">
          Created
        </th>
        <th class="px-6 py-3 compact:px-3 compact:py-1.5 text-xs font-medium tracking-wider text-left text-muted-foreground uppercase">
          Status
        </th>
        <th class="w-px"><span class="sr-only">Open</span></th>
      </tr>
    </thead>
    <tbody class="divide-y">
      {#each visibleKeys as key (key.id)}
        <tr class="relative cursor-pointer transition-colors hover:bg-muted/50">
          <td class="px-6 py-4 compact:px-3 compact:py-2 whitespace-nowrap">
            <div class="flex items-center text-sm font-medium">
              <a href="/ai-api-keys/{key.id}/" title={key.name} class="truncate lg:max-w-40 md:max-w-20 max-w-10 after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring">
                {key.name}
              </a>
            </div>
          </td>
          <td class="px-6 py-4 compact:px-3 compact:py-2 whitespace-nowrap">
            <code class="text-sm text-muted-foreground">
              {key.specifier?.substring(0, 8)}...
            </code>
          </td>
          <td class="px-6 py-4 compact:px-3 compact:py-2 whitespace-nowrap text-sm">
            {#if key.applicationId}
              <Badge variant="outline">{appMap.get(key.applicationId) || "Unknown"}</Badge>
            {:else}
              <span class="text-muted-foreground">None</span>
            {/if}
          </td>
          <td class="px-6 py-4 compact:px-3 compact:py-2 whitespace-nowrap text-sm">
            <div class="flex items-center gap-1.5">
              {humanDateShort(key.createdAt)}
              {#if section === "org" && key.createdByUserName}
                <Tooltip.Provider>
                  <Tooltip.Root>
                    <Tooltip.Trigger class="relative z-10 text-muted-foreground hover:text-foreground" aria-label="Created by {key.createdByUserName}">
                      <Info class="w-3.5 h-3.5" />
                    </Tooltip.Trigger>
                    <Tooltip.Content>Created by {key.createdByUserName}</Tooltip.Content>
                  </Tooltip.Root>
                </Tooltip.Provider>
              {/if}
            </div>
          </td>
          <td class="px-6 py-4 compact:px-3 compact:py-2 whitespace-nowrap">
            <div class="flex gap-1.5 flex-wrap">
              {#each keyBadges(key) as badge (badge.label)}
                <Badge variant={badge.variant} class={badge.class}>{badge.label}</Badge>
              {/each}
            </div>
          </td>
          <td class="pr-4 compact:pr-2 text-muted-foreground">
            <ChevronRight class="w-4 h-4" aria-hidden="true" />
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#if olderCount > 0}
    <Button
      variant="ghost"
      size="sm"
      class="w-full rounded-none border-t text-muted-foreground"
      aria-expanded={showOlder[section]}
      onclick={() => (showOlder[section] = !showOlder[section])}
    >
      {#if showOlder[section]}
        <ChevronUp class="w-4 h-4" />
        Hide older keys
      {:else}
        <ChevronDown class="w-4 h-4" />
        Show {olderCount} older {olderCount === 1 ? "key" : "keys"}
      {/if}
    </Button>
  {/if}
{/snippet}

<!-- API Keys Section -->
<Card.Root class="lg:col-span-3">
  <Card.Header>
    <div class="flex items-center justify-between">
      <div>
        <Card.Title>API Keys</Card.Title>
        <Card.Description>Manage your API keys securely.</Card.Description>
      </div>
      {#if permissions.can("apiKey", "create")}
        <Button onclick={generateNewKey}>
          <Plus class="w-4 h-4" />
          Generate New Key
        </Button>
      {/if}
    </div>
  </Card.Header>
  <Card.Content>
    <div class="overflow-auto border rounded-lg">
      {#if apiKeys.length === 0}
        <div class="flex flex-col items-center py-12 compact:py-6 text-center">
          <div class="flex items-center justify-center w-12 h-12 mb-4 rounded-full bg-muted">
            <KeyRound class="w-6 h-6 text-muted-foreground" />
          </div>
          <p class="text-sm text-muted-foreground mb-4">No API keys created yet.</p>
          {#if permissions.can("apiKey", "create")}
            <Button size="sm" onclick={generateNewKey}>
              <Plus class="w-4 h-4" />
              Create Your First Key
            </Button>
          {/if}
        </div>
      {:else}
        {#if myKeys.length > 0}
          <div class="border-b last:border-b-0">
            <div class="px-4 py-2 compact:px-3 compact:py-1 bg-muted font-semibold text-sm">
              Your Keys
            </div>
            {@render keyTable(myKeys, "mine")}
          </div>
        {/if}
        {#if orgKeys.length > 0}
          <div class="border-b last:border-b-0">
            <div class="px-4 py-2 compact:px-3 compact:py-1 bg-muted font-semibold text-sm">
              Organization Keys
            </div>
            {@render keyTable(orgKeys, "org")}
          </div>
        {/if}
      {/if}
    </div>
  </Card.Content>
</Card.Root>
