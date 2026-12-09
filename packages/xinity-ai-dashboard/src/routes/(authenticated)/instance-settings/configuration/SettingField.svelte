<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import * as Select from "$lib/components/ui/select";
  import { Switch } from "$lib/components/ui/switch";
  import type { DynamicSettingSummary } from "./dynamic-settings";
  import ListSettingInput from "./ListSettingInput.svelte";

  type Shape = Pick<DynamicSettingSummary, "kind" | "enumValues" | "isSecret">;

  let { shape, value, label, placeholder, onchange }: {
    shape: Shape;
    value: string;
    label: string;
    placeholder: string;
    onchange: (value: string) => void;
  } = $props();

  // `configBool` accepts several spellings, so a value set outside the dashboard may not be "true".
  const on = $derived(["true", "1", "yes", "on"].includes(value.trim().toLowerCase()));
</script>

{#if shape.kind === "list"}
  <ListSettingInput {value} {label} {onchange} />
{:else if shape.kind === "boolean"}
  <label class="flex w-56 cursor-pointer items-center gap-2">
    <Switch checked={on} onCheckedChange={(checked) => onchange(String(checked))} />
    <span class="text-sm text-muted-foreground">{on ? "Enabled" : "Disabled"}</span>
  </label>
{:else if shape.enumValues}
  <Select.Root type="single" {value} onValueChange={onchange}>
    <Select.Trigger class="w-56">{value || "Select a value"}</Select.Trigger>
    <Select.Content>
      {#each shape.enumValues as option (option)}
        <Select.Item value={option}>{option}</Select.Item>
      {/each}
    </Select.Content>
  </Select.Root>
{:else}
  <Input
    class="w-56 font-mono"
    type={shape.isSecret ? "password" : shape.kind === "string" ? "text" : "number"}
    aria-label={label}
    {placeholder}
    {value}
    oninput={(event) => onchange(event.currentTarget.value)}
  />
{/if}
