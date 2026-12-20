<script lang="ts">
  import { goto, invalidate } from "$app/navigation";
  import { ArrowLeft, RotateCw, Trash2 } from "@lucide/svelte";
  import { orpc } from "$lib/orpc/orpc-client";
  import { toastState } from "$lib/state/toast.svelte";
  import { permissions } from "$lib/state/permissions.svelte";
  import { humanDateShort, humanDateTime } from "$lib/util";
  import { formatTokens } from "$lib/compute/format";
  import Chart from "$lib/components/Chart.svelte";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import CopyableValue from "$lib/components/CopyableValue.svelte";
  import NoOrganization from "$lib/components/NoOrganization.svelte";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import * as Card from "$lib/components/ui/card";
  import type { ApiKeyUsageDay } from "$lib/orpc/dtos/api-key.dto";
  import type { PageData } from "./$types";
  import { keyBadges } from "../key-badges";
  import { USAGE_RANGES } from "./usage-ranges";
  import KeySettings from "./KeySettings.svelte";

  let { data }: { data: PageData } = $props();

  let confirmingRotation = $state(false);
  let rotating = $state(false);
  let rotatedSecret = $state<{ keyId: string; fullKey: string } | null>(null);

  let confirmingDeletion = $state(false);
  let deleting = $state(false);

  const mayChangeKey = $derived(data.key?.createdByUserId === data.user.id || permissions.can("apiKey", "manageAny"));
  const canUpdate = $derived(mayChangeKey && permissions.can("apiKey", "update"));
  const canDelete = $derived(mayChangeKey && permissions.can("apiKey", "delete"));

  function dayLabel(dateKey: string): string {
    const [, month, day] = dateKey.split("-").map(Number);
    return `${day}/${month}`;
  }

  function totalsOf(days: ApiKeyUsageDay[]) {
    return days.reduce(
      (sum, day) => ({
        requests: sum.requests + day.requests,
        inputTokens: sum.inputTokens + day.inputTokens,
        outputTokens: sum.outputTokens + day.outputTokens,
      }),
      { requests: 0, inputTokens: 0, outputTokens: 0 },
    );
  }

  function lastUsedText(lastUsedAt: Date | null, lastUsedDay: string | null): string {
    if (lastUsedAt) {
      return humanDateTime(lastUsedAt);
    }
    if (lastUsedDay) {
      return humanDateShort(new Date(`${lastUsedDay}T00:00:00`));
    }
    return "Never";
  }

  async function rotate(keyId: string) {
    rotating = true;
    const { error, data: rotated } = await orpc.apiKey.rotate({ id: keyId });
    rotating = false;
    confirmingRotation = false;
    if (error) {
      toastState.add("Failed to rotate the API key", "error");
      return;
    }
    rotatedSecret = { keyId, fullKey: rotated.fullKey };
    await invalidate("resource:apikeys");
  }

  async function deleteKey(keyId: string, name: string) {
    deleting = true;
    const { error } = await orpc.apiKey.delete({ id: keyId });
    deleting = false;
    confirmingDeletion = false;
    if (error) {
      toastState.add("Error deleting API key", "error");
      return;
    }
    toastState.add(`Deleted API key "${name}"`, "success");
    await goto("/ai-api-keys/", { invalidate: ["resource:apikeys"] });
  }
</script>

<svelte:head>
  <title>{data.key?.name ?? "API Key"}</title>
</svelte:head>

{#if !data.key}
  <NoOrganization />
{:else}
  {@const key = data.key}
  {@const usage = data.usage ?? []}
  {@const totals = totalsOf(usage)}
  <div class="container px-4 py-8 compact:py-4 mx-auto space-y-6 compact:space-y-3">
    <a href="/ai-api-keys/" class="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft class="w-4 h-4" />
      API Keys
    </a>

    <header class="space-y-2">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="text-2xl font-bold truncate">{key.name}</h1>
        {#each keyBadges(key) as badge (badge.label)}
          <Badge variant={badge.variant} class={badge.class}>{badge.label}</Badge>
        {/each}
      </div>
      <dl class="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
        <div><dt class="inline">Key:</dt> <dd class="inline font-mono">{key.specifier.substring(0, 8)}...</dd></div>
        <div>
          <dt class="inline">Created:</dt>
          <dd class="inline">{humanDateShort(key.createdAt)}{key.createdByUserName ? ` by ${key.createdByUserName}` : ""}</dd>
        </div>
        <div><dt class="inline">Last used:</dt> <dd class="inline">{lastUsedText(key.lastUsedAt, key.lastUsedDay)}</dd></div>
      </dl>
    </header>

    <div class="grid grid-cols-1 items-start gap-6 compact:gap-3 lg:grid-cols-3">
      <div class="space-y-6 compact:space-y-3 lg:col-span-2">
        <Card.Root>
          <Card.Header>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <Card.Title>Usage</Card.Title>
              <nav class="flex gap-1" aria-label="Usage range">
                {#each USAGE_RANGES as range (range.days)}
                  <Button
                    href="?days={range.days}"
                    variant={range.days === data.range?.days ? "secondary" : "ghost"}
                    size="sm"
                    aria-current={range.days === data.range?.days ? "page" : undefined}
                    data-sveltekit-noscroll
                    data-sveltekit-replacestate
                  >
                    {range.label}
                  </Button>
                {/each}
              </nav>
            </div>
            <Card.Description>
              {totals.requests.toLocaleString()} requests, {formatTokens(totals.inputTokens)} input and {formatTokens(totals.outputTokens)} output tokens
            </Card.Description>
          </Card.Header>
          <Card.Content>
            <div class="h-72">
              <Chart
                config={{
                  type: "line",
                  data: {
                    labels: usage.map((day) => dayLabel(day.date)),
                    datasets: [
                      {
                        label: "Requests",
                        data: usage.map((day) => day.requests),
                        backgroundColor: "rgba(160, 32, 240, 0.2)",
                        borderColor: "rgba(160, 32, 240, 1)",
                        borderWidth: 2,
                        tension: 0.3,
                        pointRadius: usage.length > 90 ? 0 : 2,
                        yAxisID: "y",
                      },
                      {
                        label: "Input Tokens",
                        data: usage.map((day) => day.inputTokens),
                        borderColor: "rgba(214, 51, 132, 0.8)",
                        borderWidth: 2,
                        tension: 0.3,
                        pointRadius: usage.length > 90 ? 0 : 2,
                        yAxisID: "y1",
                      },
                      {
                        label: "Output Tokens",
                        data: usage.map((day) => day.outputTokens),
                        borderColor: "rgba(232, 96, 74, 0.8)",
                        borderWidth: 2,
                        tension: 0.3,
                        pointRadius: usage.length > 90 ? 0 : 2,
                        yAxisID: "y1",
                      },
                    ],
                  },
                  options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    interaction: { mode: "index", intersect: false },
                    scales: {
                      y: { type: "linear", position: "left", beginAtZero: true, title: { display: true, text: "Requests" } },
                      y1: { type: "linear", position: "right", beginAtZero: true, title: { display: true, text: "Tokens" }, grid: { drawOnChartArea: false } },
                      x: { grid: { display: false } },
                    },
                    plugins: { legend: { display: true, position: "bottom" } },
                  },
                }}
              />
            </div>
          </Card.Content>
        </Card.Root>
        <div class="grid grid-cols-1 gap-6 compact:gap-3 sm:grid-cols-2">
          {#if canUpdate}
            <Card.Root>
              <Card.Header>
                <Card.Title>Secret</Card.Title>
                <Card.Description>
                  Rotating replaces the secret and keeps the key's settings and history.
                </Card.Description>
              </Card.Header>
              <Card.Content class="mt-auto space-y-3">
                {#if rotatedSecret?.keyId === key.id}
                  <CopyableValue id="rotatedKey" value={rotatedSecret.fullKey} copyLabel="Copy API key" />
                  <p class="text-xs text-muted-foreground">
                    Copy the new secret now, it is not shown again. The old secret can keep working for up to 2 minutes.
                  </p>
                {/if}
                <Button variant="outline" size="sm" onclick={() => (confirmingRotation = true)}>
                  <RotateCw class="w-4 h-4" />
                  Rotate secret
                </Button>
              </Card.Content>
            </Card.Root>
          {/if}

          {#if canDelete}
            <Card.Root>
              <Card.Header>
                <Card.Title>Delete key</Card.Title>
                <Card.Description>Clients using this key stop working, and the key cannot be restored.</Card.Description>
              </Card.Header>
              <Card.Content class="mt-auto">
                <Button variant="destructive" size="sm" onclick={() => (confirmingDeletion = true)}>
                  <Trash2 class="w-4 h-4" />
                  Delete
                </Button>
              </Card.Content>
            </Card.Root>
          {/if}
        </div>
      </div>

      {#key key.id}
        <KeySettings {key} applications={data.applications ?? []} {canUpdate} />
      {/key}
    </div>
  </div>

  <ConfirmDialog
    open={confirmingRotation}
    title="Rotate secret"
    description="A new secret replaces the current one, which can keep working for up to 2 minutes. Every client using this key needs the new secret."
    confirmLabel="Rotate"
    pending={rotating}
    onConfirm={() => void rotate(key.id)}
    onCancel={() => (confirmingRotation = false)}
  />

  <ConfirmDialog
    open={confirmingDeletion}
    title="Delete API Key"
    description="Are you sure you want to delete {key.name}? This action cannot be undone. The key can keep working for up to 2 minutes."
    confirmLabel="Delete"
    pending={deleting}
    onConfirm={() => void deleteKey(key.id, key.name)}
    onCancel={() => (confirmingDeletion = false)}
  />
{/if}
