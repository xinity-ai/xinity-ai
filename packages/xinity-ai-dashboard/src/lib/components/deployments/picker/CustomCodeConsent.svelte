<script lang="ts">
  import { Checkbox } from "$lib/components/ui/checkbox";
  import { Label } from "$lib/components/ui/label";
  import { ShieldAlert } from "@lucide/svelte";

  let {
    consented = $bindable(false),
    idSuffix = "",
  }: {
    consented: boolean;
    idSuffix?: string;
  } = $props();
</script>

<div class="flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/10 p-4">
  <ShieldAlert class="w-5 h-5 text-warning shrink-0 mt-0.5" />
  <div class="space-y-3">
    <div>
      <p class="font-medium text-warning">Custom Code Execution Required</p>
      <p class="text-sm text-warning mt-1">
        This model requires executing custom code from the model repository during inference.
        The vLLM instance will be started with <code class="bg-warning/20 px-1 rounded">--trust-remote-code</code>.
        Ensure you trust the model source before proceeding.
      </p>
    </div>
    <div class="flex items-center gap-2">
      <Checkbox
        id="custom-code-consent{idSuffix}"
        bind:checked={consented}
      />
      <Label for="custom-code-consent{idSuffix}" class="text-sm text-warning cursor-pointer">
        I understand and accept the risks of running custom code
      </Label>
    </div>
  </div>
</div>
