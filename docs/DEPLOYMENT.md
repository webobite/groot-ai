# Deploying Groot AI with GitHub Actions

This repository has four workflows:

| Workflow | Runs when | What it does |
|---|---|---|
| **CI** (`ci.yml`) | Every push to `main` and every pull request | Type-check, lint, unit tests, dependency audit, VSIX package (downloadable artifact), VS Code integration tests, ShellCheck, and a render + schema check of the Kubernetes manifests |
| **CodeQL** (`codeql.yml`) | Push, pull request, weekly | Static security analysis of the TypeScript and the workflows |
| **Release** (`release.yml`) | You publish a GitHub Release tagged `v<version>` | Checks the tag matches `package.json`, attaches the VSIX to the release, publishes to the Marketplace / Open VSX if tokens are set |
| **Deploy to GKE** (`deploy-gke.yml`) | Only when you run it by hand | `status`, `deploy`, `start`, `stop` or `rollback` the vLLM server on your cluster |

Nothing starts a GPU automatically. The deploy workflow only runs when you press **Run workflow**.

## One-time setup

You need the cluster from the README's "GCP Infrastructure Setup" section first.

### 1. Let GitHub Actions sign in to Google Cloud (Workload Identity Federation)

No JSON keys: GitHub's short-lived OIDC token is exchanged for a Google token that works only for this repository.

```bash
export PROJECT_ID=your-project-id
export PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
export REPO=webobite/groot-ai

gcloud services enable iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT_ID"

# Pool and provider that trust GitHub, limited to this repository
gcloud iam workload-identity-pools create github \
  --project "$PROJECT_ID" --location global --display-name "GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc groot-ai \
  --project "$PROJECT_ID" --location global --workload-identity-pool github \
  --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition "assertion.repository == '${REPO}' && assertion.ref == 'refs/heads/main'"

# Service account the workflow acts as. It can manage Kubernetes objects,
# nothing else (it cannot read your secrets).
gcloud iam service-accounts create groot-deployer --project "$PROJECT_ID" \
  --display-name "Groot AI GitHub deployer"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:groot-deployer@${PROJECT_ID}.iam.gserviceaccount.com" \
  --role roles/container.developer

gcloud iam service-accounts add-iam-policy-binding \
  "groot-deployer@${PROJECT_ID}.iam.gserviceaccount.com" --project "$PROJECT_ID" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/attribute.repository/${REPO}"

# The value for GCP_WORKLOAD_IDENTITY_PROVIDER below:
echo "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github/providers/groot-ai"
```

### 2. Add repository variables

GitHub → repository **Settings → Secrets and variables → Actions → Variables → New repository variable**. None of these are secret; the API key and Hugging Face token stay in Google Secret Manager.

Required:

| Variable | Example |
|---|---|
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/123456789/locations/global/workloadIdentityPools/github/providers/groot-ai` |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | `groot-deployer@your-project-id.iam.gserviceaccount.com` |
| `GCP_PROJECT_ID` | `your-project-id` |
| `GCP_SA_EMAIL` | `groot-gke-sa@your-project-id.iam.gserviceaccount.com` (the pod's service account) |
| `GCS_MODEL_CACHE_BUCKET` | `groot-model-cache-your-project-id` |

Optional (defaults shown): `GCP_ZONE` (`us-central1-a`), `GKE_CLUSTER_NAME` (`groot-cluster`), `GKE_NAMESPACE` (`groot-inference`), `GKE_DEPLOYMENT_NAME` (`groot-vllm`), `K8S_SA_NAME`, `HF_TOKEN_SECRET_NAME`, `API_KEY_SECRET_NAME`, `VLLM_MODEL`, `VLLM_IMAGE`, `GCLOUD_IMAGE`, `VLLM_MAX_MODEL_LEN`, `GPU_TYPE`, `GPU_COUNT`, `EXTERNAL_ALLOWED_CIDR`.

Secrets (only for publishing the extension): `VSCE_PAT` (Marketplace), `OVSX_PAT` (Open VSX). Both optional.

### 3. (Recommended) Require approval before deploys

**Settings → Environments → production → Required reviewers**, add yourself. Every deploy run then waits for your click.

## Running a deploy

**Actions → Deploy to GKE → Run workflow** (branch `main`):

| action | What happens |
|---|---|
| `status` | Shows the deployment, pods and rollout history. Safe, changes nothing. |
| `deploy` | Renders the manifests from your variables, runs the safety checks, and applies the chosen `component` (`app` by default). Keeps the current replica count, so a server you stopped stays stopped. |
| `start` | Scales to 1 replica. GKE adds a GPU node (paid from now on). |
| `stop` | Scales to 0. The GPU node is removed within about 10 minutes. |
| `rollback` | `kubectl rollout undo` to the previous Deployment revision. |

Tick **wait_for_ready** to wait for the pod (up to 30 minutes for a cold GPU start) and run `k8s/smoke-test.sh`, which passes only if `/health` answers 200 and `/v1/models` without a key answers 401.

## Testing after a deploy

1. `./k8s/port-forward.sh`
2. `curl -i http://localhost:8000/v1/models` → must be **401** (no key)
3. `curl -s http://localhost:8000/v1/models -H "Authorization: Bearer $(gcloud secrets versions access latest --secret=groot-api-key)"` → lists the model
4. In VS Code: **Groot AI: Set API Key**, then chat and try inline completions.

## Rolling back

- Server: run the workflow with `rollback`, then `status` to confirm.
- Extension: install the previous VSIX from an earlier release or CI artifact with `code --install-extension groot-ai-<version>.vsix`.
