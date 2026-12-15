/**
 * Validation for values that end up as arguments to gcloud and kubectl.
 *
 * Commands are run with execFile and an argument array, so nothing here is
 * passed through a shell. These checks are a second line of defence: they
 * stop an odd value (for example from a settings file you didn't write)
 * from being used as a cluster, namespace or flag.
 */

/** Kubernetes object names: RFC 1123 DNS label. */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** GCP project IDs: 6 to 30 chars, start with a letter, no trailing hyphen. */
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** GCP zone or region, e.g. us-central1-a or europe-west4. */
const LOCATION = /^[a-z]+-[a-z]+[0-9]+(-[a-z])?$/;

/** GKE cluster names: up to 40 chars, DNS-label style, start with a letter. */
const CLUSTER_NAME = /^[a-z]([-a-z0-9]{0,38}[a-z0-9])?$/;

export interface GkeConfig {
  projectId: string;
  clusterName: string;
  zone: string;
  deploymentName: string;
  namespace: string;
}

export function isDnsLabel(value: string): boolean {
  return DNS_LABEL.test(value);
}

export function isGcpProjectId(value: string): boolean {
  return PROJECT_ID.test(value);
}

export function isGcpLocation(value: string): boolean {
  return LOCATION.test(value);
}

export function isGkeClusterName(value: string): boolean {
  return CLUSTER_NAME.test(value);
}

/**
 * Returns a list of human-readable problems, or an empty list if the
 * configuration is safe to use. projectId may be empty when only kubectl
 * commands against the current context are needed.
 */
export function validateGkeConfig(config: GkeConfig, requireProject: boolean): string[] {
  const problems: string[] = [];
  if (requireProject || config.projectId) {
    if (!isGcpProjectId(config.projectId)) {
      problems.push(`groot-ai.gke.projectId "${config.projectId}" is not a valid GCP project ID`);
    }
  }
  if (!isGkeClusterName(config.clusterName)) {
    problems.push(`groot-ai.gke.clusterName "${config.clusterName}" is not a valid GKE cluster name`);
  }
  if (!isGcpLocation(config.zone)) {
    problems.push(`groot-ai.gke.zone "${config.zone}" is not a valid GCP zone or region`);
  }
  if (!isDnsLabel(config.deploymentName)) {
    problems.push(`groot-ai.gke.deploymentName "${config.deploymentName}" is not a valid Kubernetes name`);
  }
  if (!isDnsLabel(config.namespace)) {
    problems.push(`groot-ai.gke.namespace "${config.namespace}" is not a valid Kubernetes namespace`);
  }
  return problems;
}

/** The kubectl context name that `gcloud container clusters get-credentials` creates. */
export function gkeContextName(config: GkeConfig): string {
  return `gke_${config.projectId}_${config.zone}_${config.clusterName}`;
}
