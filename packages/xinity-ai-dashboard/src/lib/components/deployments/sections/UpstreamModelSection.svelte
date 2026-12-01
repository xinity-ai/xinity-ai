<script lang="ts">
  import type { ModelType } from "common-env/model-catalog";
  import { Input } from "$lib/components/ui/input";
  import { Label } from "$lib/components/ui/label";
  import * as Select from "$lib/components/ui/select";
  import type { DeploymentOf } from "$lib/orpc/dtos/model.dto";
  import { MODEL_TYPE_LABELS } from "../picker/model-labels";
  import type { SectionProps } from "./deployment-sections";
  import SummaryList from "./SummaryList.svelte";

  let { draft = $bindable(), editing, blocked = $bindable() }: SectionProps<DeploymentOf<"external">> = $props();

  const metadata = $derived(draft.external.metadata);
  const modelError = $derived(draft.external.model.trim() ? null : "Enter the model name the endpoint expects.");
  const contextLengthError = $derived(Number.isInteger(metadata.maxContextLength) && metadata.maxContextLength > 0 ? null : "Enter a whole number of tokens.");

  $effect(() => {
    blocked = Boolean(modelError || contextLengthError);
  });
</script>

{#if !editing}
  <SummaryList
    rows={[
      ["Model name", draft.external.model],
      ["Type", MODEL_TYPE_LABELS[metadata.modelType]],
      ["Context length", `${metadata.maxContextLength.toLocaleString()} tokens`],
    ]}
  />
{:else}
  <div class="space-y-4">
    <div class="space-y-1.5">
      <Label for="external-model">Model name</Label>
      <Input id="external-model" bind:value={draft.external.model} placeholder="e.g. llama-3.3-70b-instruct" aria-describedby="external-model-hint" />
      <p id="external-model-hint" class="text-xs text-muted-foreground">The name the endpoint expects in each request. Callers use the public name instead.</p>
    </div>
    <div class="grid gap-4 sm:grid-cols-2">
      <div class="space-y-1.5">
        <Label for="external-model-type">Type</Label>
        <Select.Root type="single" bind:value={() => metadata.modelType, (modelType) => (draft.external.metadata = { ...metadata, modelType: modelType as ModelType })}>
          <Select.Trigger id="external-model-type" class="w-full">{MODEL_TYPE_LABELS[metadata.modelType]}</Select.Trigger>
          <Select.Content>
            {#each Object.entries(MODEL_TYPE_LABELS) as [value, label] (value)}
              <Select.Item {value} {label} />
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="space-y-1.5">
        <Label for="external-context-length">Context length</Label>
        <Input
          id="external-context-length"
          type="number"
          min="1"
          step="1"
          bind:value={() => metadata.maxContextLength, (maxContextLength) => (draft.external.metadata = { ...metadata, maxContextLength })}
          aria-invalid={Boolean(contextLengthError)}
          aria-describedby="external-context-length-hint"
        />
        <p id="external-context-length-hint" class="text-xs {contextLengthError ? 'text-destructive' : 'text-muted-foreground'}">
          {contextLengthError ?? "Tokens the model accepts at most."}
        </p>
      </div>
    </div>
  </div>
{/if}
