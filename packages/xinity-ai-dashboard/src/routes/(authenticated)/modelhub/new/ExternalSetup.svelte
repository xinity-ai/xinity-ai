<script lang="ts">
  import { Plus, Rocket, X } from "@lucide/svelte";
  import { goto } from "$app/navigation";
  import { orpc } from "$lib/orpc/orpc-client";
  import { toastState } from "$lib/state/toast.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Input } from "$lib/components/ui/input";
  import type { DeploymentOf, ExternalCredentialInput } from "$lib/orpc/dtos/model.dto";
  import { sectionsOf, type SectionContext, type SectionDraft } from "$lib/components/deployments/sections/deployment-sections";
  import SecretInput from "$lib/components/SecretInput.svelte";
  import PanelCard from "$lib/components/deployments/PanelCard.svelte";

  let { context }: { context: SectionContext } = $props();

  const now = new Date();
  let draft = $state<DeploymentOf<"external">>({
    id: "",
    type: "external",
    name: "",
    publicSpecifier: "",
    description: null,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    external: {
      connection: { kind: "openai-compatible", version: 1, baseUrl: "" },
      model: "",
      metadata: { version: 1, modelType: "chat", maxContextLength: 131072 },
      balancing: { type: "round-robin", version: 1 },
    },
  });
  let keys = $state<Pick<ExternalCredentialInput, "label" | "key">[]>([]);
  let creating = $state(false);
  let error = $state<string | null>(null);

  const blockedSections = $state<Record<string, boolean>>({});

  function keyError(index: number): string | null {
    const { label, key } = keys[index]!;
    if (!label.trim()) {
      return "Give the key a label.";
    }
    if (keys.some((other, otherIndex) => otherIndex < index && other.label.trim() === label.trim())) {
      return "Another key already uses this label.";
    }
    return key.trim() ? null : "Enter the key.";
  }

  const ready = $derived(!Object.values(blockedSections).some(Boolean) && keys.every((_, index) => keyError(index) === null));

  async function create() {
    creating = true;
    error = null;
    const { name, publicSpecifier, enabled, external } = $state.snapshot(draft);
    const [err, created] = await orpc.deployments.create({
      type: "external",
      name: name.trim(),
      publicSpecifier: publicSpecifier.trim(),
      enabled,
      external: { ...external, model: external.model.trim() },
      credentials: keys.map(({ label, key }) => ({ label: label.trim(), key: key.trim() })),
    });
    creating = false;
    if (err) {
      error = err.message;
      return;
    }
    toastState.add(created.enabled ? `Connected "${created.name}"` : `Saved "${created.name}", disabled`, "success");
    await goto(`/modelhub/${created.id}`);
  }
</script>

<div class="grid grid-cols-[minmax(0,1fr)] gap-5 compact:gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start">
  <div class="space-y-5 compact:space-y-3">
    {#each sectionsOf(draft, context)?.sections ?? [] as section (section.title)}
      {@const Section = section.component}
      <PanelCard title={section.title}>
        <Section
          bind:draft={() => draft as SectionDraft, (next) => (draft = next as DeploymentOf<"external">)}
          bind:blocked={blockedSections[section.title]}
          {context}
          editing={true}
          changed={true}
        />
      </PanelCard>
    {/each}
  </div>

  <div class="space-y-5 compact:space-y-3">
    <PanelCard title="Keys">
      {#snippet actions()}
        <Button variant="ghost" size="sm" class="h-7" onclick={() => keys.push({ label: "", key: "" })}>
          <Plus class="w-3.5 h-3.5" />
          Add key
        </Button>
      {/snippet}
      <div class="space-y-4">
        {#each keys as entry, index (index)}
          {@const entryError = keyError(index)}
          <div class="space-y-1.5">
            <div class="flex items-start gap-2">
              <Input bind:value={entry.label} placeholder="Label, e.g. team a" aria-label="Key label" class="w-2/5" />
              <SecretInput bind:value={entry.key} placeholder="Key" aria-label="Key" class="flex-1" />
              <Button variant="ghost" size="icon" class="shrink-0" aria-label="Remove key" onclick={() => keys.splice(index, 1)}>
                <X class="w-4 h-4" />
              </Button>
            </div>
            {#if entryError}
              <p class="text-xs text-destructive">{entryError}</p>
            {/if}
          </div>
        {/each}
        <p class="text-xs text-muted-foreground">
          {keys.length === 0
            ? "Without a key, requests go to the endpoint without authentication."
            : "Requests take turns over the keys, and a key the endpoint refuses rests for a while. Keys are never shown again, only their last characters."}
        </p>
      </div>
    </PanelCard>

    <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3">
      <label class="flex items-center gap-2 text-sm cursor-pointer">
        <Checkbox bind:checked={draft.enabled} />
        Start serving right away
      </label>
      <Button onclick={create} disabled={!ready || creating}>
        <Rocket class="w-4 h-4" />
        {draft.enabled ? "Connect" : "Save disabled"}
      </Button>
      {#if error}
        <p class="w-full text-sm text-destructive">{error}</p>
      {/if}
    </div>
  </div>
</div>
