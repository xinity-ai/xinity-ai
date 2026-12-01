<script lang="ts">
  import { egressAllowed } from "common-env/egress-policy";
  import { PROVIDER_KINDS, externalConnectionSchema } from "common-env/external-deployment";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import type { DeploymentOf } from "$lib/orpc/dtos/model.dto";
  import type { SectionProps } from "./deployment-sections";
  import SummaryList from "./SummaryList.svelte";

  let { draft = $bindable(), context, editing, blocked = $bindable() }: SectionProps<DeploymentOf<"external">> = $props();

  const connection = $derived(draft.external.connection);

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

  $effect(() => {
    blocked = Boolean(baseUrlError);
  });
</script>

{#if !editing}
  <SummaryList rows={[["Base URL", connection.baseUrl], ["API", PROVIDER_KINDS[connection.kind].label]]} />
{:else}
  <div class="space-y-1.5">
    <Label for="external-base-url">Base URL</Label>
    <Input
      id="external-base-url"
      bind:value={() => connection.baseUrl, (baseUrl) => (draft.external.connection = { ...connection, baseUrl: baseUrl.trim() })}
      placeholder="https://llm.example.com/v1"
      aria-invalid={Boolean(shownError)}
      aria-describedby="external-base-url-hint"
    />
    <p id="external-base-url-hint" class="text-xs {shownError ? 'text-destructive' : 'text-muted-foreground'}">
      {shownError ?? `An endpoint that speaks the ${PROVIDER_KINDS[connection.kind].label} API, including its version path such as /v1.`}
    </p>
    {#if context.egress.mode === "allowlist"}
      <p class="text-xs text-muted-foreground">This instance sends requests only to {context.egress.allowedOrigins.join(", ")}.</p>
    {/if}
  </div>
{/if}
