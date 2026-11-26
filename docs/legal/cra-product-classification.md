# CRA product classification

Which product class of the EU Cyber Resilience Act (Regulation (EU) 2024/2847) applies to Xinity AI, and what follows from it.

## Result

Xinity AI is a product with digital elements in the **default class**. It is neither an important product (Annex III) nor a critical product (Annex IV). Its conformity is assessed by Xinity itself through internal control (Module A, Annex VIII), without a notified body.

## The product

Xinity AI is a platform for running AI on the customer's own infrastructure. Its focus is orchestration, auditability and monitoring of the models and the nodes they run on. It is generic and not built for any particular field of use. It is made available in the course of a commercial activity: the dashboard has paid tiers under the Elastic License v2, and the other components are Apache 2.0. Xinity is therefore its manufacturer, also for the open-source components.

The product consists of:

- the CLI, gateway, dashboard, daemon, tether and infoserver
- the release binaries, install scripts, container images, NixOS module and Docker Compose deployment

The model catalog at `sysinfo.xinity.ai` is not part of the product. It is a public utility for installations that do not run their own infoserver, offered without any availability commitment. The product performs all its functions with a self-hosted infoserver, which is part of the product.

Third-party software the daemon runs, such as vLLM, Ollama and model weights, is not part of the product. It is a component whose vulnerabilities Xinity reports to its maintainers (Art. 13(6)).

## Why no important or critical class

A product is important or critical only when its **core functionality** matches a category in Annex III or Annex IV (Art. 7(1)). Containing a function of such a category does not make a product important. The core functionality of Xinity AI is orchestrating, auditing and monitoring AI models and the infrastructure they run on.

The categories that come closest, and why they do not apply:

| Category | Class | Why it does not apply |
|---|---|---|
| Identity management systems and privileged access management software | Important, Class I | The dashboard signs users in and manages their roles for its own use. It does not manage identities or access for other systems. SSO delegates identity to the customer's existing identity provider. |
| Network management systems | Important, Class I | The dashboard and daemon manage model deployments on GPU nodes, not network devices or network configuration. |
| Security information and event management (SIEM) systems | Important, Class I | The audit trail records actions within Xinity AI, and the metrics cover Xinity AI and the nodes and models it manages. Forwarding the audit trail to an external SIEM is an export. Xinity AI does not collect or analyse security events from other systems. |
| Hypervisors and container runtime systems | Important, Class II | The daemon starts model containers through an existing container runtime such as Docker. It is not a runtime itself. |
| Firewalls, intrusion detection and prevention systems | Important, Class II | The gateway authenticates API keys and routes requests to models. It does not filter network traffic or detect intrusions. |

None of the Annex IV categories (hardware security boxes, smart meter gateways, smartcards) apply to software.

Xinity AI is also not a high-risk AI system under the AI Act (Art. 12 CRA). It is generic infrastructure for running models and not built or advertised for any specific high-risk use listed there. Customers decide what they use it for, including such uses.

## What follows

- **Conformity assessment:** internal control (Module A, Annex VIII). No notified body is involved.
- **Cybersecurity risk assessment** (Art. 13(2)): written by Xinity, part of the technical documentation.
- **Technical documentation** (Annex VII): includes the risk assessment, the SBOM of each release and the [vulnerability handling process](../security/vulnerability-handling.md).
- **EU declaration of conformity** (Annex V): issued by Xinity.
- **CE marking:** affixed by Xinity once the declaration is issued.

The full obligations apply from 11 December 2027. The reporting obligations for actively exploited vulnerabilities and severe incidents have applied since 11 September 2026.

## When to revisit

Revisit this classification when the core functionality of Xinity AI changes, in particular:

- when the gateway starts filtering or blocking prompts and responses (guardrails), check it against the firewall and intrusion prevention category
- if Xinity AI becomes an identity provider that other systems sign their users in through
- if it ships its own container runtime
