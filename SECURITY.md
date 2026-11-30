# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, use one of the following:

- **GitHub private vulnerability reporting** (preferred): [Report a vulnerability](../../security/advisories/new) via the GitHub Security tab on this repository
- **Email:** security@xinity.ai

Please include as much of the following as you can:

- A description of the vulnerability and its potential impact
- The component(s) affected (gateway, dashboard, daemon, CLI, etc.)
- The affected version, if known
- Steps to reproduce or a proof of concept
- Whether you know of the vulnerability being exploited
- Any suggested mitigations, if known

We will acknowledge receipt within 5 business days and aim to provide an initial assessment within 14 days.

## What happens after a report

1. We confirm the vulnerability and rate its severity with a CVSS score.
2. We fix it and ship the fix in a release. 
3. We publish a [GitHub Security Advisory](../../security/advisories) with a CVE identifier once the fix is available. It names the affected and fixed versions, describes the impact and severity, and says how to remedy it.

We keep you informed along the way and credit you in the advisory unless you prefer to remain anonymous.

How we handle vulnerabilities internally, including what we report to the EU authorities, is described in [Vulnerability handling](docs/security/vulnerability-handling.md).

## Disclosure Policy

We follow coordinated disclosure. We ask that you give us reasonable time to investigate and release a fix before public disclosure.

## Supported Versions

Until 1.0, only the latest release receives security fixes. Upgrade to the latest release to get them.

From 1.0 on, each major version keeps receiving security fixes for 2 years after the next major version is released.

## Staying informed

Security fixes are announced through the [advisories](../../security/advisories) of this repository, which also appear in the GitHub Advisory Database and in the vulnerability scanners that read it. Watch this repository for security alerts to be notified.

## Scope

This policy covers the Xinity AI software in this repository and everything released from it:

- The CLI, gateway, dashboard, daemon, tether and infoserver
- The release binaries and install scripts
- The container images on `ghcr.io/xinity-ai`
- The NixOS module and the Docker Compose deployment

A vulnerability in a third-party dependency is in scope when it makes Xinity AI exploitable. Otherwise, please report it to that project directly. We update our dependencies promptly when upstream fixes are available. Inference engines and model weights the daemon runs, such as vLLM, Ollama or models from Hugging Face, are third-party software.
