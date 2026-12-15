#!/bin/bash
# port-forward.sh
# Quick access to vLLM from your Mac during development.
#
# Usage: ./k8s/port-forward.sh
# Then hit: http://localhost:8000/v1/chat/completions

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found. Run: cp k8s/.env.example k8s/.env"
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

echo "🌳 Groot AI — Port Forward to vLLM"
echo "=================================="
echo ""

# Check if the deployment is running
REPLICAS=$(kubectl get deployment "$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" \
  -o jsonpath='{.spec.replicas}' 2>/dev/null || echo "0")

if [ "$REPLICAS" = "0" ] || [ -z "$REPLICAS" ]; then
  echo "Server is scaled to 0. Starting it..."
  kubectl scale deployment "$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" --replicas=1
  echo "Waiting for the server to be ready (GPU node + model load, up to ~20 minutes)..."
  # rollout status waits for the pod to exist and be ready; 'kubectl wait -l'
  # fails straight away if the pod hasn't been created yet.
  kubectl rollout status deployment "$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" --timeout=30m
fi

echo ""
echo "vLLM is running. Starting port forward..."
echo ""
echo "API available at: http://localhost:${VLLM_PORT} (only on this machine)"
echo "  Health:      http://localhost:${VLLM_PORT}/health"
echo "  Chat:        http://localhost:${VLLM_PORT}/v1/chat/completions"
echo "  Completions: http://localhost:${VLLM_PORT}/v1/completions"
echo ""
echo "Press Ctrl+C to stop."
echo ""

kubectl port-forward svc/"$GKE_DEPLOYMENT_NAME" -n "$GKE_NAMESPACE" "${VLLM_PORT}:80"
