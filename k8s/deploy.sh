#!/bin/bash
# deploy.sh — Render templates and apply to GKE
#
# Usage: ./k8s/deploy.sh [component]
#
# Components:
#   all        — Namespace + ServiceAccount + Deployment + internal Service (default)
#   namespace  — Namespace + ServiceAccount only
#   app        — Deployment + internal Service. Keeps the current replica count,
#                so re-applying never starts a GPU node you had scaled to zero.
#   external   — External LoadBalancer Service (needs EXTERNAL_ALLOWED_CIDR)
#   render     — Render templates into k8s/.rendered/ and run the safety
#                checks, without calling kubectl (used by CI)
#
# Prerequisites:
#   1. Copy k8s/.env.example to k8s/.env and fill in values
#   2. gcloud auth login
#   3. kubectl configured for your cluster

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
RENDERED_DIR="$SCRIPT_DIR/.rendered"
COMPONENT="${1:-all}"

case "$COMPONENT" in
  all|namespace|app|external|render) ;;
  *)
    echo "Unknown component: $COMPONENT"
    echo "Usage: ./k8s/deploy.sh [all|namespace|app|external|render]"
    exit 1
    ;;
esac

# ── Check .env exists ──────────────────────────────────────
if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found"
  echo "Run: cp k8s/.env.example k8s/.env"
  echo "Then fill in your values."
  exit 1
fi

# ── Load environment variables ─────────────────────────────
set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

# Defaults for settings added after the first release, so older .env files work.
: "${GCLOUD_IMAGE:=gcr.io/google.com/cloudsdktool/google-cloud-cli:slim}"
: "${EXTERNAL_ALLOWED_CIDR:=}"

# ── Validate required variables ────────────────────────────
# Only these variables are substituted into the templates. Anything else that
# looks like $VAR (for example $VLLM_API_KEY inside the container's shell
# script) is left alone, so the container can read it at runtime.
TEMPLATE_VARS=(
  GCP_PROJECT_ID GKE_NAMESPACE GKE_DEPLOYMENT_NAME GCP_SA_EMAIL K8S_SA_NAME
  HF_TOKEN_SECRET_NAME API_KEY_SECRET_NAME GCS_MODEL_CACHE_BUCKET
  VLLM_MODEL VLLM_IMAGE GCLOUD_IMAGE VLLM_GPU_MEMORY_UTIL VLLM_MAX_MODEL_LEN
  VLLM_MAX_NUM_SEQS VLLM_DTYPE VLLM_PORT GPU_TYPE GPU_COUNT
  REPLICAS EXTERNAL_ALLOWED_CIDR
)

missing=()
for name in "${TEMPLATE_VARS[@]}"; do
  case "$name" in REPLICAS|EXTERNAL_ALLOWED_CIDR) continue ;; esac
  if [ -z "${!name:-}" ]; then
    missing+=("$name")
  fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "ERROR: these variables are empty or missing in $ENV_FILE:"
  printf '  %s\n' "${missing[@]}"
  exit 1
fi

# Kubernetes names must be DNS labels. Checking here keeps odd values out of
# the rendered YAML and out of kubectl arguments.
dns_label='^[a-z0-9]([-a-z0-9]*[a-z0-9])?$'
for name in GKE_NAMESPACE GKE_DEPLOYMENT_NAME K8S_SA_NAME; do
  if ! [[ "${!name}" =~ $dns_label ]]; then
    echo "ERROR: $name='${!name}' is not a valid Kubernetes name (lowercase letters, digits and '-')."
    exit 1
  fi
done

# ── Work out the replica count ─────────────────────────────
# Re-applying the Deployment must not start the GPU node if you scaled it to
# zero, so keep whatever the cluster has. First deploy starts one replica.
if [ "$COMPONENT" = "render" ]; then
  REPLICAS="${REPLICAS:-1}"
else
  current="$(kubectl get deployment "$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" \
    -o jsonpath='{.spec.replicas}' 2>/dev/null || true)"
  REPLICAS="${current:-1}"
fi
export REPLICAS

echo "🌳 Groot AI — Deploying to GKE"
echo "==============================="
echo "Project:    $GCP_PROJECT_ID"
echo "Cluster:    ${GKE_CLUSTER_NAME:-?} (${GCP_ZONE:-?})"
echo "Namespace:  $GKE_NAMESPACE"
echo "Model:      $VLLM_MODEL"
echo "Replicas:   $REPLICAS"
echo ""

# ── Render templates with envsubst ─────────────────────────
mkdir -p "$RENDERED_DIR"
chmod 700 "$RENDERED_DIR"

SHELL_FORMAT=""
for name in "${TEMPLATE_VARS[@]}"; do
  SHELL_FORMAT+="\${$name} "
done

render() {
  local template="$1"
  local output
  output="$RENDERED_DIR/$(basename "$template")"
  envsubst "$SHELL_FORMAT" < "$template" > "$output"
  echo "  Rendered: $(basename "$template")"
}

echo "Rendering templates..."
render "$SCRIPT_DIR/namespace-sa.yaml"
render "$SCRIPT_DIR/deployment.yaml"
render "$SCRIPT_DIR/service.yaml"
render "$SCRIPT_DIR/service-external.yaml"
echo ""

# ── Safety checks on the rendered output ───────────────────
fail=0

# The API key must reach vLLM as a runtime variable, never as an empty string.
if grep -qE -- '--api-key[[:space:]]+(""|'"''"'|$)' "$RENDERED_DIR/deployment.yaml"; then
  echo "ERROR: rendered deployment passes an empty --api-key to vLLM."
  fail=1
fi
# The $(...) below is a literal string to look for, not something to expand.
# shellcheck disable=SC2016
if ! grep -qF 'VLLM_API_KEY="$(cat /secrets/api-key)"' "$RENDERED_DIR/deployment.yaml"; then
  echo "ERROR: rendered deployment no longer reads the API key from /secrets/api-key."
  fail=1
fi

# Every template variable should have been replaced.
for name in "${TEMPLATE_VARS[@]}"; do
  if grep -q "\${$name}" "$RENDERED_DIR"/*.yaml; then
    echo "ERROR: \${$name} was not substituted."
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "Refusing to continue. Nothing was applied."
  exit 1
fi
echo "Safety checks passed."
echo ""

# ── Apply based on component argument ──────────────────────
apply_namespace() {
  echo "Applying namespace + service account..."
  kubectl apply -f "$RENDERED_DIR/namespace-sa.yaml"
}

apply_app() {
  echo "Applying deployment + service..."
  kubectl apply -f "$RENDERED_DIR/service.yaml"
  kubectl apply -f "$RENDERED_DIR/deployment.yaml"
}

apply_external() {
  if [ -z "$EXTERNAL_ALLOWED_CIDR" ] || [ "$EXTERNAL_ALLOWED_CIDR" = "0.0.0.0/0" ]; then
    echo "ERROR: set EXTERNAL_ALLOWED_CIDR in k8s/.env to the IP range allowed to reach"
    echo "the LoadBalancer, for example your own IP as 203.0.113.10/32."
    echo "Opening it to everyone (0.0.0.0/0) is not allowed, because the API is plain HTTP."
    exit 1
  fi
  echo "WARNING: the external LoadBalancer is plain HTTP. Your code and API key cross"
  echo "the internet unencrypted. Prefer ./k8s/port-forward.sh when you can."
  echo "Applying external LoadBalancer service (allowed from $EXTERNAL_ALLOWED_CIDR)..."
  kubectl apply -f "$RENDERED_DIR/service-external.yaml"
}

case "$COMPONENT" in
  render)
    echo "Rendered manifests are in $RENDERED_DIR (nothing applied)."
    exit 0
    ;;
  all)
    apply_namespace
    apply_app
    echo ""
    echo "✅ Core deployment applied!"
    echo ""
    echo "To also expose externally (+\$18/month, needs EXTERNAL_ALLOWED_CIDR):"
    echo "  ./k8s/deploy.sh external"
    ;;
  namespace)
    apply_namespace
    ;;
  app)
    apply_app
    ;;
  external)
    apply_external
    echo ""
    echo "External IP provisioning... check with:"
    echo "  kubectl get svc ${GKE_DEPLOYMENT_NAME}-external -n ${GKE_NAMESPACE}"
    ;;
esac

echo ""
echo "Watch pods: kubectl get pods -n $GKE_NAMESPACE -w"
echo "View logs:  kubectl logs -n $GKE_NAMESPACE -l app=groot -c vllm -f"
