import * as http from 'http';
import * as https from 'https';

/**
 * Small HTTP helpers on top of Node's http/https modules, with the things a
 * long-lived editor extension needs: timeouts, cancellation and UTF-8 safe
 * streaming. No dependency on the vscode module, so it can be unit-tested.
 */

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    body: string
  ) {
    super(`Server returned HTTP ${status}${body ? `: ${truncate(body, 300)}` : ''}`);
    this.name = 'HttpError';
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

export class AbortError extends Error {
  constructor() {
    super('Request was cancelled');
    this.name = 'AbortError';
  }
}

export interface RequestOptions {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Overall time limit for the whole request, in ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface StreamOptions {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Time allowed until the response headers arrive, in ms. */
  firstByteTimeoutMs?: number;
  /** Longest allowed silence between chunks once streaming, in ms. */
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

const MAX_ERROR_BODY = 64 * 1024;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

type RequestFn = typeof http.request;

function transportFor(url: URL): RequestFn {
  if (url.protocol === 'https:') {
    return https.request;
  }
  if (url.protocol === 'http:') {
    return http.request;
  }
  throw new Error(`Unsupported URL protocol "${url.protocol}". Use http:// or https://.`);
}

/**
 * Send a request and resolve with the response body as text.
 * Rejects with HttpError for 4xx/5xx, TimeoutError, or AbortError.
 */
export function requestText(url: string, options: RequestOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        cleanup();
        fn();
      }
    };

    if (options.signal?.aborted) {
      reject(new AbortError());
      return;
    }

    let parsed: URL;
    let doRequest: RequestFn;
    try {
      parsed = new URL(url);
      doRequest = transportFor(parsed);
    } catch (err) {
      reject(err);
      return;
    }

    const req = doRequest(parsed, { method: options.method, headers: options.headers }, (res) => {
      res.setEncoding('utf8');
      let data = '';
      res.on('data', (chunk: string) => {
        if (data.length < MAX_ERROR_BODY * 16) {
          data += chunk;
        }
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 400) {
          finish(() => reject(new HttpError(status, data)));
        } else {
          finish(() => resolve(data));
        }
      });
      res.on('error', (err) => finish(() => reject(err)));
    });

    const timer = options.timeoutMs
      ? setTimeout(() => {
          finish(() => reject(new TimeoutError(`No response within ${Math.round(options.timeoutMs! / 1000)} s`)));
          req.destroy();
        }, options.timeoutMs)
      : undefined;

    const onAbort = () => {
      finish(() => reject(new AbortError()));
      req.destroy();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener('abort', onAbort);
    }

    req.on('error', (err) => finish(() => reject(err)));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * Send a request and pass each piece of the response body to onText as it
 * arrives, decoded as UTF-8 (multi-byte characters split across network
 * chunks are handled). Resolves when the server ends the response.
 */
export function streamText(
  url: string,
  options: StreamOptions,
  onText: (text: string) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        cleanup();
        fn();
      }
    };

    if (options.signal?.aborted) {
      reject(new AbortError());
      return;
    }

    let parsed: URL;
    let doRequest: RequestFn;
    try {
      parsed = new URL(url);
      doRequest = transportFor(parsed);
    } catch (err) {
      reject(err);
      return;
    }

    const arm = (ms: number | undefined, message: string) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (ms) {
        timer = setTimeout(() => {
          finish(() => reject(new TimeoutError(message)));
          req.destroy();
        }, ms);
      }
    };

    const req = doRequest(parsed, { method: options.method, headers: options.headers }, (res) => {
      res.setEncoding('utf8');
      const status = res.statusCode ?? 0;

      if (status >= 400) {
        let errorBody = '';
        res.on('data', (chunk: string) => {
          if (errorBody.length < MAX_ERROR_BODY) {
            errorBody += chunk;
          }
        });
        res.on('end', () => finish(() => reject(new HttpError(status, errorBody))));
        res.on('error', (err) => finish(() => reject(err)));
        return;
      }

      const idleMessage = `The server stopped sending data for ${Math.round((options.idleTimeoutMs ?? 0) / 1000)} s`;
      arm(options.idleTimeoutMs, idleMessage);

      res.on('data', (chunk: string) => {
        arm(options.idleTimeoutMs, idleMessage);
        if (!settled) {
          onText(chunk);
        }
      });
      res.on('end', () => finish(() => resolve()));
      res.on('error', (err) => finish(() => reject(err)));
    });

    arm(
      options.firstByteTimeoutMs,
      `No response from the server within ${Math.round((options.firstByteTimeoutMs ?? 0) / 1000)} s`
    );

    const onAbort = () => {
      finish(() => reject(new AbortError()));
      req.destroy();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener('abort', onAbort);
    }

    req.on('error', (err) => finish(() => reject(err)));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}
