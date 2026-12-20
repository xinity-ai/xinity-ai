<script lang="ts">
  import { invalidate } from "$app/navigation";
  import Modal from "$lib/components/Modal.svelte";
  import DialogPanel from "$lib/components/DialogPanel.svelte";
  import CopyableValue from "$lib/components/CopyableValue.svelte";
  import { orpc } from "$lib/orpc/orpc-client";
  import { toastState } from "$lib/state/toast.svelte";
  import { PAST_EXPIRY, futureExpiry, toDateTimeLocal } from "./expiry-input";

  // shadcn components
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import * as Alert from "$lib/components/ui/alert";
  import * as Select from "$lib/components/ui/select";

  type Application = { id: string; name: string; description?: string | null };

  let {
    showModal = $bindable(false),
    applications = [],
  }: {
    showModal?: boolean;
    applications?: Application[];
  } = $props();

  let name = $state("");
  let fullCreatedKeyValue = $state("");
  let saving = $state(false);

  let selectedApplicationId = $state("__none__");
  let newApplicationDescription = $state("");
  let expiry = $state("");

  const willCreateApplication = $derived(selectedApplicationId === "__new__");
  const noApplication = $derived(selectedApplicationId === "__none__");

  const applicationLabel = $derived(
    selectedApplicationId === "__none__"
      ? "No default application"
      : selectedApplicationId === "__new__"
        ? `Create new application "${name || "..."}"`
        : applications.find((a) => a.id === selectedApplicationId)?.name ?? "Select...",
  );

  async function createKey() {
    saving = true;

    const createPayload: any = {
      name,
      enabled: true,
    };

    // Determine application handling
    if (willCreateApplication) {
      if (!name.trim()) {
        toastState.add("Please enter a name for the API key", "error");
        saving = false;
        return;
      }
      createPayload.createApplication = {
        name,
        description: newApplicationDescription || undefined,
      };
    } else if (!noApplication) {
      createPayload.applicationId = selectedApplicationId;
    }
    // If noApplication: key is created without a default application
    if (expiry) {
      const expiresAt = futureExpiry(expiry);
      if (!expiresAt) {
        toastState.add(PAST_EXPIRY, "error");
        saving = false;
        return;
      }
      createPayload.expiresAt = expiresAt;
    }

    const { error, data: key } = await orpc.apiKey.create(createPayload);

    if (error) {
      console.error(error);
      toastState.add("Failed to create API key", "error");
      saving = false;
    } else {
      fullCreatedKeyValue = key.fullKey;
      saving = false;
      invalidate("resource:apikeys");
    }
  }

  function close() {
    showModal = false;
    name = "";
    fullCreatedKeyValue = "";
    selectedApplicationId = "__none__";
    newApplicationDescription = "";
    expiry = "";
  }

  let nameInput: HTMLElement | undefined = $state();

  $effect(() => {
    if (showModal && nameInput) {
      nameInput.focus();
    }
  });
</script>

<Modal open={showModal} onClose={close}>
  <DialogPanel>
    <h2 class="text-lg font-semibold mb-4">Generate New API Key</h2>

    <form
      onsubmit={(e) => { e.preventDefault(); void createKey(); }}
      class="space-y-4"
    >
      <div class="space-y-2">
        <Label for="keyName">Key Name</Label>
        <input
          type="text"
          id="keyName"
          bind:value={name}
          bind:this={nameInput}
          placeholder="e.g., Production API, Mobile App, etc."
          class="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      </div>

      <div class="space-y-2">
        <Label for="appSelect">Default Application</Label>
        <Select.Root type="single" bind:value={selectedApplicationId}>
          <Select.Trigger id="appSelect" class="w-full">
            {applicationLabel}
          </Select.Trigger>
          <Select.Content portalProps={{ disabled: true }}>
            <Select.Item value="__none__" label="No default application" />
            <Select.Item value="__new__" label={'Create new application "' + (name || "...") + '"'} />
            {#each applications as app}
              <Select.Item value={app.id} label={app.name} />
            {/each}
          </Select.Content>
        </Select.Root>
        {#if noApplication}
          <p class="text-xs text-muted-foreground">
            Calls will be uncategorized unless you send an X-Application header.
          </p>
        {/if}
      </div>

      {#if !fullCreatedKeyValue}
        <div class="space-y-2">
          <Label for="keyExpiry">Expiry (optional)</Label>
          <Input id="keyExpiry" type="datetime-local" bind:value={expiry} min={toDateTimeLocal(new Date())} />
          <p class="text-xs text-muted-foreground">The key stops working at this time. It can be changed later on the key's page.</p>
        </div>
      {/if}

      {#if willCreateApplication}
        <Alert.Root class="bg-primary/5 border-primary/20">
          <Alert.Description>
            <p class="text-sm font-medium mb-2">Creating new application</p>
            <div class="space-y-2">
              <Label for="appDesc" class="text-xs">Description (optional)</Label>
              <textarea
                id="appDesc"
                bind:value={newApplicationDescription}
                placeholder="Describe the purpose of this application..."
                rows="2"
                class="flex min-h-15 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              ></textarea>
            </div>
          </Alert.Description>
        </Alert.Root>
      {/if}

      {#if fullCreatedKeyValue}
        <div class="space-y-2">
          <Label>Key Value</Label>
          <CopyableValue id="fullKey" value={fullCreatedKeyValue} copyLabel="Copy API key" />
          <p class="text-xs text-muted-foreground">
            Make sure to copy this key now. You won't be able to see the full key again.
          </p>
        </div>
      {/if}

      <div class="flex justify-end gap-2">
        {#if fullCreatedKeyValue}
          <Button onclick={close}>OK</Button>
        {:else}
          <Button variant="outline" type="button" onclick={close}>Cancel</Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Creating..." : "Create"}
          </Button>
        {/if}
      </div>
    </form>
  </DialogPanel>
</Modal>
