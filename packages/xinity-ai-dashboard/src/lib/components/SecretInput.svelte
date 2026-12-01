<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import { cn } from "$lib/utils.js";

  let {
    value = $bindable(""),
    placeholder,
    "aria-label": ariaLabel,
    class: className,
  }: { value?: string; placeholder?: string; "aria-label"?: string; class?: string } = $props();
</script>

<!-- A password field reads as a login to password managers, which then offer to overwrite the user's own password with
     the secret. A masked text field with their opt-out attributes keeps them away. -->
<Input
  type="text"
  bind:value
  autocomplete="off"
  autocapitalize="off"
  spellcheck={false}
  data-1p-ignore=""
  data-lpignore="true"
  data-bwignore=""
  data-form-type="other"
  class={cn("[-webkit-text-security:disc]", className)}
  {placeholder}
  aria-label={ariaLabel}
/>
