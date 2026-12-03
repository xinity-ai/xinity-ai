<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";

  let { class: className = "" }: { class?: string } = $props();
</script>

<Badge
  variant="outline"
  class="border-success/40 bg-success/10 text-success {className}"
>
  New
</Badge>
