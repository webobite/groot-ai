# Changelog

All notable changes to Groot AI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- "Groot AI" output channel with a log of requests, kubectl calls and failures (`Groot AI: Show Logs`, and a Show Logs button on server errors). The API key, prompts and code are never logged.
- Live server status dot in the chat header (online, starting, stopping, stopped, problem); click it to check again.
- `Fix Errors` now sends the problems VS Code reports for the selected lines (compiler and lint errors) along with the code.
- `Groot AI: Ask About This File` asks a question with the whole active file as context. Excluded files (such as `.env` and keys) are never sent; long files are cut at a line boundary.

### Security

- API key moved to VS Code secret storage; server and cluster settings are user-only; extension disabled in untrusted workspaces.
- vLLM always requires the API key; external LoadBalancer needs an allowed source range.
- Shell commands run without a shell and every GKE setting is validated.

## [0.1.0] - 2026-09-02

### Added

- Chat panel with streaming responses via Server-Sent Events (SSE)
- Inline code completions using Fill-in-the-Middle (FIM) with Tab to accept
- Context menu actions: Explain, Refactor, Generate Tests, Fix Errors
- GKE server controls: start/stop inference server from VS Code Command Palette
- Status bar indicator showing server state (online/offline/starting)
- Full Kubernetes deployment manifests for vLLM on GKE with NVIDIA L4 GPU
- Workload Identity integration (no static JSON keys)
- Secret Manager integration for HF token and API key
- Cluster autoscaler support (scale GPU nodes 0 to 1 on demand)
- `deploy.sh`, `port-forward.sh`, `stop-server.sh` operational scripts
- Environment-based configuration via `k8s/.env` with `envsubst` templating
- OpenAI-compatible API client supporting any vLLM-served model

### Infrastructure

- GKE Standard cluster with separate default and GPU node pools
- On-demand g2-standard-4 VMs with NVIDIA L4 (24GB VRAM)
- Init container pattern for fetching secrets from GCP Secret Manager
- Three-tier health probes: startup (21 min budget), liveness, readiness
- Recreate deployment strategy for single-GPU exclusivity
