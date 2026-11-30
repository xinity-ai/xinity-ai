<script lang="ts">
  import { PROVIDER_KINDS } from "common-env/external-deployment";
  import type { DeploymentOf } from "$lib/orpc/dtos/model.dto";
  import type { PanelContext } from "./deployment-views";
  import { MODEL_TYPE_LABELS } from "$lib/components/deployments/picker/model-labels";
  import PanelCard from "$lib/components/deployments/PanelCard.svelte";
  import SummaryList from "$lib/components/deployments/sections/SummaryList.svelte";

  let { deployment }: { deployment: DeploymentOf<"external">; context: PanelContext } = $props();

  const rows = $derived.by((): [string, string][] => {
    const { connection, model, metadata } = deployment.external;
    return [
      ["Upstream model", model],
      ["Endpoint", connection.baseUrl],
      ["API", PROVIDER_KINDS[connection.kind].label],
      ["Model type", MODEL_TYPE_LABELS[metadata.modelType]],
      ["Context length", `${metadata.maxContextLength.toLocaleString()} tokens`],
    ];
  });
</script>

<PanelCard title="Model">
  <SummaryList {rows} />
</PanelCard>
