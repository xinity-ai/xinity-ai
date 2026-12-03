<script lang="ts">
  import type { PageData } from "./$types";
  import { refreshAll } from "$app/navigation";
  import { Switch } from "$lib/components/ui/switch";
  import { Label } from "$lib/components/ui/label";
  import * as Select from "$lib/components/ui/select";
  import type { Theme } from "common-db";
  import SettingsForm from "../SettingsForm.svelte";

  const { data }: { data: PageData } = $props();

  const themeLabels: Record<Theme, string> = { light: "Light", dark: "Dark", system: "System" };
</script>

<SettingsForm
  title="Display Settings"
  description="Customize the appearance of the dashboard"
  user={data.fullUser}
  fields={["displaySettings"]}
  onSaved={refreshAll}
>
  {#snippet children(settings)}
    <div class="flex items-center justify-between">
      <div class="space-y-0.5">
        <Label for="theme">Theme</Label>
        <p class="text-sm text-muted-foreground">System follows the appearance setting of your device</p>
      </div>
      <Select.Root type="single" bind:value={settings.displaySettings.theme}>
        <Select.Trigger id="theme" class="w-32">
          {themeLabels[settings.displaySettings.theme]}
        </Select.Trigger>
        <Select.Content>
          {#each Object.entries(themeLabels) as [theme, label] (theme)}
            <Select.Item value={theme} {label} />
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
    <div class="flex items-center justify-between">
      <div class="space-y-0.5">
        <Label for="compact-view">Compact View</Label>
        <p class="text-sm text-muted-foreground">Use a more compact layout with less spacing</p>
      </div>
      <Switch
        id="compact-view"
        bind:checked={settings.displaySettings.compactView}
      />
    </div>
  {/snippet}
</SettingsForm>
