<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import type { ModelLicense } from "common-env/model-catalog";

  let { license, class: className = "" }: { license: ModelLicense; class?: string } = $props();

  const tone = $derived(
    license.use === "open"
      ? "border-border text-muted-foreground"
      : license.use === "conditional"
        ? "border-warning/40 bg-warning/10 text-warning"
        : "border-destructive/40 bg-destructive/10 text-destructive",
  );

  const label = $derived(license.use === "unknown" ? "License unknown" : license.name);
</script>

<Badge variant="outline" class="max-w-full {tone} {className}" title={license.summary ? `${license.name}: ${license.summary}` : license.name}>
  <span class="truncate">{label}</span>
</Badge>
