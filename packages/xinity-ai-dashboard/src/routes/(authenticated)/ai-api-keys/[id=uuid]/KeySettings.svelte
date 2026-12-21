<script lang="ts">
  import { untrack } from "svelte";
  import { invalidate } from "$app/navigation";
  import type { ApiKeyDetailDto, ApiKeySettingsDto } from "$lib/orpc/dtos/api-key.dto";
  import type { ApplicationDto } from "$lib/orpc/dtos/application.dto";
  import { orpc } from "$lib/orpc/orpc-client";
  import { toastState } from "$lib/state/toast.svelte";
  import { humanDateTime } from "$lib/util";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import { Switch } from "$lib/components/ui/switch";
  import * as Card from "$lib/components/ui/card";
  import * as Select from "$lib/components/ui/select";
  import { PAST_EXPIRY, futureExpiry, toDateTimeLocal } from "../expiry-input";

  const NO_APPLICATION = "__none__";

  let { key, applications, canUpdate }: {
    key: ApiKeyDetailDto;
    applications: ApplicationDto[];
    canUpdate: boolean;
  } = $props();

  let name = $state(untrack(() => key.name));
  let applicationId = $state(untrack(() => key.applicationId ?? NO_APPLICATION));
  let expiry = $state(untrack(() => (key.expiresAt ? toDateTimeLocal(key.expiresAt) : "")));
  let saving = $state(false);

  const applicationLabel = $derived(
    applications.find((app) => app.id === applicationId)?.name ?? "No default application",
  );
  const detailsChanged = $derived(name !== key.name || applicationId !== (key.applicationId ?? NO_APPLICATION));

  async function run(action: () => Promise<{ error: unknown }>, failure: string, success?: string) {
    saving = true;
    const { error } = await action();
    saving = false;
    if (error) {
      toastState.add(failure, "error");
      return;
    }
    if (success) {
      toastState.add(success, "success");
    }
    await invalidate("resource:apikeys");
  }

  function saveDetails() {
    return run(
      () => orpc.apiKey.update({ id: key.id, name, applicationId: applicationId === NO_APPLICATION ? null : applicationId }),
      "Failed to update API key",
      "API key updated",
    );
  }

  function setExpiry() {
    const expiresAt = futureExpiry(expiry);
    if (!expiresAt) {
      toastState.add(PAST_EXPIRY, "error");
      return;
    }
    return saveExpiry(expiresAt);
  }

  function saveExpiry(expiresAt: Date | null) {
    return run(
      () => orpc.apiKey.updateSettings({ id: key.id, expiresAt }),
      "Failed to update the expiry",
      expiresAt ? `The key expires on ${humanDateTime(expiresAt)}` : "The key no longer expires",
    );
  }

  function saveLogging(change: { collectData?: boolean; settings?: Partial<ApiKeySettingsDto> }) {
    return run(() => orpc.apiKey.updateSettings({ id: key.id, ...change }), "Failed to update logging");
  }

  function saveEnabled(enabled: boolean) {
    return run(
      () => orpc.apiKey.toggleEnabled({ id: key.id, enabled }),
      "Failed to update key status",
      enabled ? undefined : "Deactivated the key. It can keep working for up to 2 minutes.",
    );
  }
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>Settings</Card.Title>
  </Card.Header>
  <Card.Content class="space-y-6 compact:space-y-3">
    <label class="flex items-center gap-2 text-sm">
      <Switch
        bind:checked={() => key.enabled, (enabled) => void saveEnabled(enabled)}
        disabled={!canUpdate || saving}
      />
      Active
    </label>

    <form class="space-y-3" onsubmit={(e) => { e.preventDefault(); void saveDetails(); }}>
      <div class="space-y-2">
        <Label for="keyName">Name</Label>
        <Input id="keyName" bind:value={name} disabled={!canUpdate} />
      </div>
      <div class="space-y-2">
        <Label for="keyApplication">Default Application</Label>
        <Select.Root type="single" bind:value={applicationId} disabled={!canUpdate}>
          <Select.Trigger id="keyApplication" class="w-full">{applicationLabel}</Select.Trigger>
          <Select.Content>
            <Select.Item value={NO_APPLICATION} label="No default application" />
            {#each applications as app (app.id)}
              <Select.Item value={app.id} label={app.name} />
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      {#if canUpdate}
        <Button type="submit" size="sm" disabled={saving || !detailsChanged || !name.trim()}>Save</Button>
      {/if}
    </form>

    <form class="space-y-2" onsubmit={(e) => { e.preventDefault(); void setExpiry(); }}>
      <Label for="keyExpiry">Expiry</Label>
      {#if canUpdate}
        <div class="flex flex-wrap gap-2">
          <Input id="keyExpiry" type="datetime-local" bind:value={expiry} min={toDateTimeLocal(new Date())} class="w-auto" />
          <Button type="submit" size="sm" disabled={saving || !expiry}>Set expiry</Button>
          {#if key.expiresAt}
            <Button type="button" variant="outline" size="sm" disabled={saving} onclick={() => { expiry = ""; void saveExpiry(null); }}>
              Remove expiry
            </Button>
          {/if}
        </div>
      {/if}
      <p class="text-xs text-muted-foreground">
        {key.expiresAt ? `The key stops working on ${humanDateTime(key.expiresAt)}.` : "The key does not expire."}
      </p>
    </form>

    <div class="space-y-3">
      <Label>Logging</Label>
      <label class="flex items-center gap-2 text-sm">
        <Switch
          bind:checked={() => key.collectData, (collectData) => void saveLogging({ collectData })}
          disabled={!canUpdate || saving}
        />
        Log calls
      </label>
      <label class="flex items-center gap-2 text-sm">
        <Switch
          bind:checked={() => key.settings.enforceCollectData, (enforceCollectData) => void saveLogging({ settings: { enforceCollectData } })}
          disabled={!canUpdate || saving}
        />
        Ignore the request's store field
      </label>
    </div>
  </Card.Content>
</Card.Root>
