<script lang="ts">
  import { page } from "$app/state";

  const VIEWS = [
    { href: "/instance-settings/compute/", label: "Machines" },
    { href: "/instance-settings/compute/mesh/", label: "Mesh" },
  ];

  const currentPath = $derived(page.url.pathname.replace(/\/?$/, "/"));
</script>

<nav class="flex w-fit rounded-lg border border-border bg-card p-0.5 text-sm" aria-label="Compute views">
  {#each VIEWS as view (view.href)}
    <a
      href={view.href}
      aria-current={currentPath === view.href ? "page" : undefined}
      class="px-3 py-1 rounded-md transition-colors {currentPath === view.href
        ? 'bg-xinity-purple/10 text-xinity-purple font-medium'
        : 'text-muted-foreground hover:text-foreground'}"
    >
      {view.label}
    </a>
  {/each}
</nav>
