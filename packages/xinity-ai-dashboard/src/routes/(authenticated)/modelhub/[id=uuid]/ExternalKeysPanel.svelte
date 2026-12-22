<script lang="ts">
  import { Check, Pencil, Plus, Trash2, X } from "@lucide/svelte";
  import type { CredentialFailure } from "common-env/external-deployment";
  import { orpc } from "$lib/orpc/orpc-client";
  import type { DeploymentOf } from "$lib/orpc/dtos/model.dto";
  import { formatRelativeTime } from "$lib/compute/format";
  import { humanDateTime } from "$lib/util";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import SecretInput from "$lib/components/SecretInput.svelte";
  import PanelCard from "$lib/components/deployments/PanelCard.svelte";
  import type { PanelContext } from "./deployment-views";

  let { deployment, context }: { deployment: DeploymentOf<"external">; context: PanelContext } = $props();

  type Credential = { id: string; label: string; keyHint: string; lastFailure: CredentialFailure | null; lastUsedAt: Date | null; createdAt: Date };

  const FAILURE_LABELS: Record<CredentialFailure["reason"], string> = {
    "rate-limited": "rate limited",
    exhausted: "out of quota",
    rejected: "refused",
  };

  let credentials = $state<Credential[] | null>(null);
  let loadError = $state<string | null>(null);
  let adding = $state(false);
  let newLabel = $state("");
  let newKey = $state("");
  let renaming = $state<{ id: string; label: string } | null>(null);
  let removing = $state<Credential | null>(null);
  let pending = $state(false);
  let error = $state<string | null>(null);

  async function load() {
    const [err, listed] = await orpc.deployments.credentials({ id: deployment.id });
    if (err) {
      loadError = err.message;
      return;
    }
    loadError = null;
    credentials = listed;
  }

  $effect(() => {
    void deployment.id;
    void deployment.external.connection.baseUrl;
    void load();
  });

  const FILTER_FROM = 10;

  const restingFailure = (credential: Credential) => {
    const failure = credential.lastFailure;
    return failure && Date.parse(failure.until) > Date.now() ? failure : null;
  };

  function restingText(failure: CredentialFailure): string {
    return `Resting until ${humanDateTime(failure.until)}, ${FAILURE_LABELS[failure.reason]} (HTTP ${failure.status})`;
  }

  // Resting keys lead, soonest back first, so trouble stays on top however long the list is.
  const ordered = $derived.by(() => {
    const rank = (credential: Credential) => {
      const failure = restingFailure(credential);
      return failure ? Date.parse(failure.until) : Infinity;
    };
    return [...(credentials ?? [])].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  });

  const restingCount = $derived(ordered.filter((credential) => restingFailure(credential)).length);

  const summary = $derived.by(() => {
    const total = ordered.length;
    const keys = `${total} ${total === 1 ? "key" : "keys"}`;
    if (restingCount === 0) {
      return total === 1 ? `${keys}, in use` : `${keys}, all in use`;
    }
    return `${keys}, ${total - restingCount} in use, ${restingCount} resting`;
  });

  let filter = $state("");
  const shown = $derived.by(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? ordered.filter(({ label, keyHint }) => label.toLowerCase().includes(needle) || keyHint.toLowerCase().includes(needle)) : ordered;
  });

  // Each change to the keys changes the deployment's health, so the page reloads with them.
  async function afterChange(err: { message: string } | null) {
    pending = false;
    if (err) {
      error = err.message;
      return false;
    }
    error = null;
    await Promise.all([load(), context.onChanged()]);
    return true;
  }

  async function add() {
    pending = true;
    const [err] = await orpc.deployments.addCredential({ id: deployment.id, label: newLabel.trim(), key: newKey.trim() });
    if (await afterChange(err)) {
      adding = false;
      newLabel = "";
      newKey = "";
    }
  }

  async function relabel() {
    if (!renaming) {
      return;
    }
    pending = true;
    const [err] = await orpc.deployments.relabelCredential({ id: deployment.id, credentialId: renaming.id, label: renaming.label.trim() });
    if (await afterChange(err)) {
      renaming = null;
    }
  }

  async function remove() {
    if (!removing) {
      return;
    }
    pending = true;
    const [err] = await orpc.deployments.removeCredential({ id: deployment.id, credentialId: removing.id });
    removing = null;
    await afterChange(err);
  }
</script>

<PanelCard title="Keys">
  {#snippet actions()}
    {#if context.canEdit && !adding}
      <Button variant="ghost" size="sm" class="h-7" onclick={() => (adding = true)}>
        <Plus class="w-3.5 h-3.5" />
        Add key
      </Button>
    {/if}
  {/snippet}
  <div class="space-y-3">
    {#if loadError}
      <p class="text-sm text-destructive">{loadError}</p>
    {:else if credentials === null}
      <div class="h-10 rounded-md bg-muted animate-pulse"></div>
    {:else if credentials.length === 0}
      <p class="text-sm text-muted-foreground">No keys, so requests go to the endpoint without authentication.</p>
    {:else}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm {restingCount > 0 ? 'text-warning' : 'text-muted-foreground'}">{summary}</p>
        {#if ordered.length >= FILTER_FROM}
          <Input bind:value={filter} placeholder="Filter by label" aria-label="Filter keys by label" class="h-8 max-w-56" />
        {/if}
      </div>
      {#if shown.length === 0}
        <p class="text-sm text-muted-foreground">No key matches "{filter.trim()}".</p>
      {:else}
        <ul class="divide-y rounded-md border max-h-[26rem] overflow-y-auto">
          {#each shown as credential (credential.id)}
            {@const failure = restingFailure(credential)}
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              {#if renaming?.id === credential.id}
                <Input bind:value={renaming.label} aria-label="Key label" class="h-8 max-w-56" />
                <Button variant="ghost" size="icon" class="h-8 w-8" aria-label="Save label" onclick={relabel} disabled={pending || !renaming.label.trim()}>
                  <Check class="w-4 h-4" />
                </Button>
                <Button variant="ghost" size="icon" class="h-8 w-8" aria-label="Cancel" onclick={() => (renaming = null)} disabled={pending}>
                  <X class="w-4 h-4" />
                </Button>
              {:else}
                <span class="font-medium">{credential.label}</span>
                <span class="font-mono text-xs text-muted-foreground">{credential.keyHint ? `…${credential.keyHint}` : "short key"}</span>
                <span class="text-xs {failure ? 'text-warning' : 'text-muted-foreground'}">{failure ? restingText(failure) : "In use"}</span>
                <span class="text-xs text-muted-foreground" title={credential.lastUsedAt ? humanDateTime(credential.lastUsedAt) : undefined}>{credential.lastUsedAt ? `last used ${formatRelativeTime(credential.lastUsedAt.valueOf(), Date.now())}` : "never used"}</span>
                {#if context.canEdit}
                  <span class="ml-auto flex items-center">
                    <Button variant="ghost" size="icon" class="h-8 w-8" aria-label="Relabel {credential.label}" onclick={() => (renaming = { id: credential.id, label: credential.label })}>
                      <Pencil class="w-3.5 h-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" class="h-8 w-8 text-destructive hover:text-destructive" aria-label="Remove {credential.label}" onclick={() => (removing = credential)}>
                      <Trash2 class="w-3.5 h-3.5" />
                    </Button>
                  </span>
                {/if}
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      <p class="text-xs text-muted-foreground">Requests take turns over the keys. A key the endpoint refuses rests for a while before it is tried again.</p>
    {/if}

    {#if adding}
      <div class="flex flex-wrap items-center gap-2">
        <Input bind:value={newLabel} placeholder="Label, e.g. team a" aria-label="Key label" class="h-8 max-w-56" />
        <SecretInput bind:value={newKey} placeholder="Key" aria-label="Key" class="h-8 flex-1 min-w-40" />
        <Button size="sm" onclick={add} disabled={pending || !newLabel.trim() || !newKey.trim()}>Add</Button>
        <Button variant="ghost" size="sm" onclick={() => (adding = false)} disabled={pending}>Cancel</Button>
      </div>
      <p class="text-xs text-muted-foreground">The key is never shown again, only its last characters.</p>
    {/if}

    {#if error}
      <p class="text-sm text-destructive">{error}</p>
    {/if}
  </div>
</PanelCard>

<ConfirmDialog
  open={removing !== null}
  title="Remove key"
  description={removing ? `Requests stop using "${removing.label}" right away, and the key is deleted.` : ""}
  confirmLabel="Remove"
  {pending}
  onConfirm={remove}
  onCancel={() => (removing = null)}
/>
