<script lang="ts">
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Label } from "$lib/components/ui/label";
  import { ExternalLink, ScrollText } from "@lucide/svelte";
  import type { ModelLicense } from "common-env/model-catalog";

  let {
    licenses,
    consented = $bindable(false),
    idSuffix = "",
  }: {
    licenses: ModelLicense[];
    consented: boolean;
    idSuffix?: string;
  } = $props();

  const forbidsCommercialUse = $derived(
    licenses.some(license => license.use === "non-commercial" || license.use === "unknown"),
  );

  const tone = $derived(
    forbidsCommercialUse ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-warning/30 bg-warning/10 text-warning",
  );
</script>

<div class="flex items-start gap-3 rounded-lg border p-4 {tone}">
  <ScrollText class="w-5 h-5 shrink-0 mt-0.5" />
  <div class="space-y-3 min-w-0">
    <p class="font-medium">
      {forbidsCommercialUse ? "Restricted license" : "License conditions apply"}
    </p>

    {#each licenses as license (license.name)}
      <div class="text-sm">
        <p class="font-medium">
          {license.use === "unknown" ? "License terms unknown" : license.name}
        </p>
        {#if license.summary}
          <p class="mt-0.5">{license.summary}</p>
        {/if}
        <a
          href={license.url}
          target="_blank"
          rel="noopener noreferrer"
          class="inline-flex items-center gap-1 mt-1 underline underline-offset-2 hover:no-underline"
        >
          Read the license
          <ExternalLink class="w-3 h-3" />
        </a>
      </div>
    {/each}

    <div class="flex items-center gap-2">
      <Checkbox id="license-consent{idSuffix}" bind:checked={consented} />
      <Label for="license-consent{idSuffix}" class="text-sm cursor-pointer">
        I have read the license and accept responsibility for using this model within its terms
      </Label>
    </div>
  </div>
</div>
