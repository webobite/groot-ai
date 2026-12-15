import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { VllmClient } from './vllmClient';
import { log } from './log';
import { GkeConfig, gkeContextName, validateGkeConfig } from './lib/validation';

export type ServerStatus = 'unknown' | 'online' | 'offline' | 'starting' | 'stopping' | 'error';

const COMMAND_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 15_000;
const POLL_LIMIT_MS = 30 * 60_000;

/**
 * Run a CLI tool with an argument array. No shell is involved, so values
 * from settings can never be interpreted as shell syntax.
 *
 * On Windows gcloud is a .cmd script, which Node can only start through a
 * shell. Every value we pass is checked by validateGkeConfig first, and those
 * patterns allow only letters, digits and '-', so that path is safe too.
 */
function run(tool: 'gcloud' | 'kubectl', args: string[]): Promise<string> {
  const isWindows = process.platform === 'win32';
  const file = isWindows && tool === 'gcloud' ? 'gcloud.cmd' : tool;
  log.info(`${tool} ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, shell: isWindows && tool === 'gcloud' },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim().split('\n').slice(-3).join(' ');
          log.error(`${tool} ${args[0]} failed`, detail || err.message);
          reject(new Error(detail || err.message));
        } else {
          resolve(String(stdout));
        }
      }
    );
  });
}

/**
 * Controls the GKE inference server (start/stop) directly from VS Code.
 *
 * HOW IT WORKS:
 * We use `kubectl` to scale the Kubernetes deployment up (replicas=1) or
 * down (replicas=0). Scaling to 0 lets GKE's autoscaler remove the GPU
 * node, so you stop paying for it within minutes. Scaling to 1 makes the
 * autoscaler provision a GPU node, pull the image and load the model,
 * which takes several minutes.
 *
 * PREREQUISITES:
 * - gcloud CLI installed and authenticated
 * - kubectl installed
 */
export class ServerControl implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly statusEmitter = new vscode.EventEmitter<ServerStatus>();
  readonly onDidChangeStatus = this.statusEmitter.event;
  private status: ServerStatus = 'unknown';
  private isChecking = false;
  private isBusy = false;

  constructor(private readonly client: VllmClient) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBarItem.command = 'groot-ai.serverStatus';
    this.setStatus('unknown');
    this.statusBarItem.show();
  }

  get currentStatus(): ServerStatus {
    return this.status;
  }

  private getConfig(): GkeConfig {
    const config = vscode.workspace.getConfiguration('groot-ai');
    return {
      projectId: config.get<string>('gke.projectId', '').trim(),
      clusterName: config.get<string>('gke.clusterName', 'groot-cluster').trim(),
      zone: config.get<string>('gke.zone', 'us-central1-a').trim(),
      deploymentName: config.get<string>('gke.deploymentName', 'groot-vllm').trim(),
      namespace: config.get<string>('gke.namespace', 'groot-inference').trim(),
    };
  }

  /** kubectl arguments that pin the right cluster when we know which one it is. */
  private kubectlTarget(config: GkeConfig): string[] {
    const target = ['-n', config.namespace];
    if (config.projectId) {
      target.push('--context', gkeContextName(config));
    }
    return target;
  }

  private reportInvalid(problems: string[]): void {
    this.setStatus('error');
    void vscode.window.showErrorMessage(`Groot: fix your settings first. ${problems.join('; ')}.`);
  }

  /**
   * Scale the deployment to 1 replica, then wait until it is ready.
   */
  async startServer(): Promise<void> {
    if (this.isBusy) {
      void vscode.window.showInformationMessage('Groot: a start or stop is already in progress.');
      return;
    }

    let config = this.getConfig();
    if (!config.projectId) {
      const input = await vscode.window.showInputBox({
        prompt: 'Enter your GCP Project ID',
        placeHolder: 'my-project-123456',
        ignoreFocusOut: true,
        validateInput: (v) =>
          validateGkeConfig({ ...config, projectId: v.trim() }, true).some((p) => p.includes('projectId'))
            ? 'Not a valid GCP project ID'
            : undefined,
      });
      if (!input) {
        return;
      }
      await vscode.workspace
        .getConfiguration('groot-ai')
        .update('gke.projectId', input.trim(), vscode.ConfigurationTarget.Global);
      // Use the value just entered, not the stale configuration snapshot.
      config = { ...config, projectId: input.trim() };
    }

    const problems = validateGkeConfig(config, true);
    if (problems.length > 0) {
      this.reportInvalid(problems);
      return;
    }

    this.isBusy = true;
    this.setStatus('starting');
    try {
      await run('gcloud', [
        'container',
        'clusters',
        'get-credentials',
        config.clusterName,
        '--zone',
        config.zone,
        '--project',
        config.projectId,
      ]);
      await run('kubectl', ['scale', 'deployment', config.deploymentName, '--replicas=1', ...this.kubectlTarget(config)]);
    } catch (err) {
      this.isBusy = false;
      this.setStatus('error');
      showErrorWithLogs(`Groot: failed to start the server. ${errorMessage(err)}`);
      return;
    }

    try {
      await this.pollUntilReady(config);
    } finally {
      this.isBusy = false;
    }
  }

  /**
   * Scale the deployment to 0 replicas. The autoscaler then drains and
   * removes the GPU node.
   */
  async stopServer(): Promise<void> {
    if (this.isBusy) {
      void vscode.window.showInformationMessage('Groot: a start or stop is already in progress.');
      return;
    }
    const config = this.getConfig();
    const problems = validateGkeConfig(config, false);
    if (problems.length > 0) {
      this.reportInvalid(problems);
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      'Stop the Groot inference server? This releases the GPU node and stops GPU charges.',
      { modal: true },
      'Stop Server'
    );
    if (confirm !== 'Stop Server') {
      return;
    }

    this.isBusy = true;
    this.setStatus('stopping');
    try {
      await run('kubectl', ['scale', 'deployment', config.deploymentName, '--replicas=0', ...this.kubectlTarget(config)]);
      this.setStatus('offline');
      void vscode.window.showInformationMessage('Groot: server stopped. The GPU node will be released shortly.');
    } catch (err) {
      this.setStatus('error');
      showErrorWithLogs(`Groot: failed to stop the server. ${errorMessage(err)}`);
    } finally {
      this.isBusy = false;
    }
  }

  /** Read desired and ready replicas from the cluster. */
  private async readReplicas(config: GkeConfig): Promise<{ desired: number; ready: number }> {
    const out = await run('kubectl', [
      'get',
      'deployment',
      config.deploymentName,
      ...this.kubectlTarget(config),
      '-o',
      'jsonpath={.spec.replicas} {.status.readyReplicas}',
    ]);
    const [desired, ready] = out.trim().split(/\s+/).map((v) => parseInt(v, 10));
    return { desired: Number.isFinite(desired) ? desired : 0, ready: Number.isFinite(ready) ? ready : 0 };
  }

  /**
   * Check the server status. With quiet=true (used at startup) only the
   * status bar changes; no notifications are shown.
   */
  async checkStatus(quiet = false): Promise<void> {
    if (this.isChecking || this.isBusy) {
      return;
    }
    this.isChecking = true;
    const notify = (message: string) => {
      if (!quiet) {
        void vscode.window.showInformationMessage(message);
      }
    };

    try {
      const config = this.getConfig();
      const problems = validateGkeConfig(config, false);
      if (problems.length === 0) {
        try {
          const { desired, ready } = await this.readReplicas(config);
          if (ready > 0) {
            this.setStatus('online');
            notify(`Groot: server is online (${ready} replica${ready > 1 ? 's' : ''} ready).`);
          } else if (desired > 0) {
            this.setStatus('starting');
            notify('Groot: server is starting (waiting for the GPU node and model).');
          } else {
            this.setStatus('offline');
            notify('Groot: server is offline (scaled to 0).');
          }
          return;
        } catch {
          // kubectl missing or cluster unreachable: fall back to HTTP below.
        }
      } else if (!quiet) {
        this.reportInvalid(problems);
        return;
      }

      const health = await this.client.healthCheck();
      if (health.ok) {
        this.setStatus('online');
        notify(`Groot: server is online. Models: ${health.models?.join(', ') || 'unknown'}`);
      } else {
        this.setStatus('offline');
        notify('Groot: server is offline or not reachable.');
      }
    } finally {
      this.isChecking = false;
    }
  }

  /**
   * Poll the deployment until a replica is ready, showing progress the user
   * can cancel. Uses kubectl (not the HTTP endpoint), because the API is
   * only reachable through port-forward, which may not be running yet.
   */
  private async pollUntilReady(config: GkeConfig): Promise<void> {
    const ready = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Groot: starting the inference server (GPU node + model load, usually 5 to 10 minutes)',
        cancellable: true,
      },
      async (_progress, token) => {
        const deadline = Date.now() + POLL_LIMIT_MS;
        while (Date.now() < deadline && !token.isCancellationRequested) {
          try {
            const { ready: count } = await this.readReplicas(config);
            if (count > 0) {
              return true;
            }
          } catch {
            // Transient errors while the node comes up are expected.
          }
          await sleep(POLL_INTERVAL_MS, token);
        }
        return token.isCancellationRequested ? undefined : false;
      }
    );

    if (ready === true) {
      this.setStatus('online');
      const health = await this.client.healthCheck();
      void vscode.window.showInformationMessage(
        health.ok
          ? `Groot: the inference server is ready. Models: ${health.models?.join(', ') || 'unknown'}`
          : 'Groot: the inference server is ready. Run ./k8s/port-forward.sh to connect.'
      );
    } else if (ready === false) {
      this.setStatus('error');
      void vscode.window.showWarningMessage(
        'Groot: the server did not become ready within 30 minutes. Check the pod with kubectl describe pod.'
      );
    } else {
      this.setStatus('starting');
    }
  }

  private setStatus(status: ServerStatus) {
    if (status !== this.status) {
      log.info(`Server status: ${status}`);
    }
    const icons: Record<ServerStatus, string> = {
      unknown: '$(question)',
      online: '$(check)',
      offline: '$(circle-slash)',
      starting: '$(sync~spin)',
      stopping: '$(sync~spin)',
      error: '$(error)',
    };
    this.status = status;
    this.statusBarItem.text = `${icons[status]} Groot`;
    this.statusBarItem.tooltip = `Groot AI server: ${status}. Click to refresh.`;
    this.statusBarItem.backgroundColor =
      status === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.statusEmitter.fire(status);
  }

  dispose() {
    this.statusBarItem.dispose();
    this.statusEmitter.dispose();
  }
}

/** An error pop-up with a button that opens the Groot AI output channel. */
function showErrorWithLogs(message: string): void {
  void vscode.window.showErrorMessage(message, 'Show Logs').then((choice) => {
    if (choice === 'Show Logs') {
      log.show();
    }
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number, token: vscode.CancellationToken): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    const sub = token.onCancellationRequested(done);
    function done() {
      clearTimeout(timer);
      sub.dispose();
      resolve();
    }
  });
}
