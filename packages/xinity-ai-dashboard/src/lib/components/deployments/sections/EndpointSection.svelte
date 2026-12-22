<script lang="ts">
  import { egressAllowed } from "common-env/egress-policy";
  import { PROVIDER_KINDS, externalConnectionSchema, type ProviderKind } from "common-env/external-deployment";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import * as Select from "$lib/components/ui/select";
  import type { DeploymentOf } from "$lib/orpc/dtos/model.dto";
  import type { SectionProps } from "./deployment-sections";
  import SummaryList from "./SummaryList.svelte";

  let { draft = $bindable(), saved, context, editing, blocked = $bindable() }: SectionProps<DeploymentOf<"external">> = $props();

  const connection = $derived(draft.external.connection);
  const kind = $derived(PROVIDER_KINDS[connection.kind]);

  const baseUrlError = $derived.by(() => {
    if (!connection.baseUrl.trim()) {
      return "Enter the endpoint's base URL.";
    }
    if (!externalConnectionSchema.safeParse(connection).success) {
      return "Enter an http or https URL.";
    }
    return egressAllowed(context.egress, connection.baseUrl)
      ? null
      : `The instance's egress policy does not allow requests to ${new URL(connection.baseUrl).origin}.`;
  });

  // An untouched field gets no error yet, though it still blocks saving.
  const shownError = $derived(connection.baseUrl ? baseUrlError : null);

  // Keys are only ever sent to the origin they were entered for.
  const discardsKeys = $derived(
    saved !== undefined && !baseUrlError && new URL(saved.external.connection.baseUrl).origin !== new URL(connection.baseUrl).origin,
  );

  $effect(() => {
    blocked = Boolean(baseUrlError);
  });
</script>

{#if !editing}
  <SummaryList rows={[["API", kind.label], ["Base URL", connection.baseUrl]]} />
{:else}
  <div class="space-y-4">
    {#if context.creating}
      <div class="space-y-1.5">
        <Label for="external-kind">API</Label>
        <Select.Root
          type="single"
          bind:value={() => connection.kind, (next) => (draft.external.connection = { kind: next as ProviderKind, version: 1, baseUrl: connection.baseUrl })}
        >
          <Select.Trigger id="external-kind" class="w-full">{kind.label}</Select.Trigger>
          <Select.Content>
            {#each Object.entries(PROVIDER_KINDS) as [value, { label }] (value)}
              <Select.Item {value} {label} />
            {/each}
          </Select.Content>
        </Select.Root>
        <p class="text-xs text-muted-foreground">Fixed once the deployment exists.</p>
      </div>
    {:else}
      <SummaryList rows={[["API", kind.label]]} />
    {/if}
    <div class="space-y-1.5">
      <Label for="external-base-url">Base URL</Label>
      <Input
        id="external-base-url"
        bind:value={() => connection.baseUrl, (baseUrl) => (draft.external.connection = { ...connection, baseUrl: baseUrl.trim() })}
        placeholder={kind.exampleBaseUrl}
        aria-invalid={Boolean(shownError)}
        aria-describedby="external-base-url-hint"
      />
      <p id="external-base-url-hint" class="text-xs {shownError ? 'text-destructive' : 'text-muted-foreground'}">
        {shownError ?? `The base URL of the ${kind.label} API, ${kind.baseUrlHint}.`}
      </p>
      {#if discardsKeys}
        <p class="text-xs text-warning">Saving a different origin also removes all of this deployment's keys. Add the keys for the new endpoint afterwards.</p>
      {/if}
      {#if context.egress.mode === "allowlist"}
        <p class="text-xs text-muted-foreground">This instance sends requests only to {context.egress.allowedOrigins.join(", ")}.</p>
      {/if}
    </div>
  </div>
{/if}
