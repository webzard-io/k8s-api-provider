// highly inspired by https://github.com/lensapp/lens/blob/1a29759bff/src/common/k8s-api/kube-api.ts
import ky, { SearchParamsOption, Options } from 'ky';
import { get, cloneDeep } from 'lodash-es';
import type {
  APIResource,
  APIResourceList,
  ListMeta,
  ObjectMeta,
  Status,
} from 'kubernetes-types/meta/v1';
import mitt from 'mitt';
import { IProviderPlugin } from './plugin';

export function informerLog(
  name: string,
  ...args: Parameters<typeof console.log>
) {
  // eslint-disable-next-line no-console
  return console.log(`[REFINE K8s ${name}]`, ...args);
}

export type UnstructuredList = {
  apiVersion: string;
  kind: string;
  metadata: ListMeta;
  items: Unstructured[];
};

export type Unstructured = {
  id: string;
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
};

export type KubeApiQueryParams = {
  watch?: boolean | number;
  resourceVersion?: string;
  timeoutSeconds?: number;
  limit?: number; // doesn't work with ?watch
  continue?: string; // might be used with ?limit from second request
  labelSelector?: string | string[]; // restrict list of objects by their labels, e.g. labelSelector: ["label=value"]
  fieldSelector?: string | string[]; // restrict list of objects by their fields, e.g. fieldSelector: "field=name"
  namespace?: string;
};

type ResourceDescriptor = {
  /**
   * The name of the kubernetes resource
   */
  name: string;

  /**
   * The namespace that the resource lives in (if the resource is namespaced)
   *
   * Note: if not provided and the resource kind is namespaced, then this defaults to `"default"`
   */
  namespace?: string;
};

export type KubeApiListOptions = {
  namespace?: string;
  query?: KubeApiQueryParams;
  fetchOptions?: Options;
};

type KubeApiListWatchOptions<T> = KubeApiListOptions & {
  onResponse?: (response: T, event?: WatchEvent) => void;
  onEvent?: (event: WatchEvent) => void;
  signal?: AbortSignal;
  retryFlag?: boolean;
};

type KubeApiLinkRef = {
  resourceBasePath: string;
  resource: string;
  name?: string;
  namespace?: string;
};

type KubeObjectConstructor = {
  resourceBasePath: string;
  namespace?: string;
  resource: string;
};

export type KubeApiOptions = {
  basePath: string;
  watchWsBasePath?: string;
  kubeApiTimeout?: number | false;
  /**
   * The constructor for the kube objects returned from the API
   */
  objectConstructor: KubeObjectConstructor;
};

export type StopWatchHandler = () => void;

export type K8sObject = {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
};

type ExtendedWebsocketClient = WebSocket & {
  pingTimeout?: ReturnType<typeof setTimeout>;
};

export type WatchEvent = {
  type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'PING';
  object: Unstructured;
};

/** Only heartbeats and usable object events prove the watch is healthy. */
function parseWatchEvent(message: string): WatchEvent {
  const event: WatchEvent | null = JSON.parse(message);
  if (event?.type === 'PING') {
    return event;
  }
  if (
    (event?.type === 'ADDED' ||
      event?.type === 'MODIFIED' ||
      event?.type === 'DELETED') &&
    event.object?.metadata?.name
  ) {
    return event;
  }
  throw new Error('Invalid watch event');
}

function createKubeApiURL({
  resourceBasePath,
  namespace,
  resource,
  name,
}: KubeApiLinkRef): string {
  const parts = [resourceBasePath];

  if (namespace) {
    parts.push(`namespaces/${namespace}`);
  }

  parts.push(resource);

  if (name) {
    parts.push(name);
  }

  return parts.join('/');
}

function findLine(buffer: string, fn: (line: string) => void): string {
  const newLineIndex = buffer.indexOf('\n');
  // if the buffer doesn't contain a new line, do nothing
  if (newLineIndex === -1) {
    return buffer;
  }
  const chunk = buffer.slice(0, buffer.indexOf('\n'));
  const newBuffer = buffer.slice(buffer.indexOf('\n') + 1);

  // found a new line! execute the callback
  fn(chunk);

  // there could be more lines, checking again
  return findLine(newBuffer, fn);
}

function heartbeat(ws: ExtendedWebsocketClient) {
  clearTimeout(ws.pingTimeout);

  /**
   * Currently SKS will send PING message every 30 seconds,
   * and we add 50% buffer(15 seconds) to it.
   * If the client does not receive message for 45 seconds,
   * it will close the connection and retry.
   *
   * TODO: make the timeout value configurable
   */
  ws.pingTimeout = setTimeout(() => {
    ws.close();
  }, 30_000 * 1.5);
}

type KubeAPIEvent = {
  change: {
    type: WatchEvent['type'];
    basePath: string;
    items: Unstructured[];
  };
};

/** Only handle transport cancellations; callbacks can throw their own AbortError. */
function ignoreRequestAbort(signal: AbortSignal) {
  return (error: unknown) => {
    if (
      signal.aborted &&
      (error === signal.reason ||
        (error instanceof Error && error.name === 'AbortError'))
    ) {
      return undefined;
    }
    throw error;
  };
}

/**
 * How long a watch connection has to stay up to count as healthy when it
 * delivers no data, see `trackWatchHealth`.
 */
const STABLE_WATCH_MS = 10_000;

/**
 * A watch connection is healthy once it delivers data or stays up for
 * `STABLE_WATCH_MS`; only then does the retry backoff start over. Resetting it
 * on connect would retry a stream that closes right away every second.
 */
function trackWatchHealth(markHealthy: () => void) {
  let connectedAt: number | undefined;
  return {
    connected() {
      connectedAt = Date.now();
    },
    received: markHealthy,
    disconnected() {
      if (
        connectedAt !== undefined &&
        Date.now() - connectedAt >= STABLE_WATCH_MS
      ) {
        markHealthy();
      }
    },
  };
}

const event = mitt<KubeAPIEvent>();

const _globalApiVersionResourceCache: Record<string, ApiVersionResourceCache> =
  {};

function initApiVersionResourceCache(basePath: string) {
  if (!_globalApiVersionResourceCache[basePath]) {
    _globalApiVersionResourceCache[basePath] = new ApiVersionResourceCache(
      basePath
    );
  }
  return _globalApiVersionResourceCache[basePath];
}

class ApiVersionResourceCache {
  cache: Record<string, APIResourceList> = {};
  basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  public async resource(
    apiVersion: string,
    kind: string
  ): Promise<APIResource> {
    const localVarPath = this.apiVersionPath(apiVersion);
    const { resources } = await this.fetchAndCache(localVarPath);
    return resources.find(r => r.kind === kind)!;
  }

  public async resourceByName(
    resourcePath: string,
    name: string,
    signal?: AbortSignal
  ) {
    const localVarPath = `${this.basePath}${resourcePath}`;
    const { resources } = await this.fetchAndCache(localVarPath, signal);
    return resources.find(r => r.name === name)!;
  }

  public apiVersionPath(apiVersion: string): string {
    const api = apiVersion.includes('/') ? 'apis' : 'api';

    return [this.basePath, api, apiVersion].join('/');
  }

  private async fetchAndCache(localVarPath: string, signal?: AbortSignal) {
    if (!this.cache[localVarPath]) {
      const resources = await ky
        .get(localVarPath, { signal })
        .json<APIResourceList>();
      this.cache[localVarPath] = resources;
    }
    return this.cache[localVarPath];
  }
}

export class KubeApi<T extends UnstructuredList> {
  private watchWsBasePath?: string;
  private basePath: string;
  private resourceBasePath: string;
  private namespace?: string;
  resource: string;
  private maxTimeout = Math.pow(2, 10) * 1000;
  /** `resetRetryState()` handlers of the running list-watch sessions */
  private sessions = new Set<() => void>();
  private apiVersionResourceCache: ApiVersionResourceCache;
  private kubeApiTimeout?: false | number;

  constructor(protected options: KubeApiOptions) {
    const { objectConstructor, basePath, watchWsBasePath, kubeApiTimeout } =
      options;

    this.options = options;
    this.watchWsBasePath = watchWsBasePath;
    this.basePath = basePath;
    this.resourceBasePath = objectConstructor.resourceBasePath;
    this.namespace = objectConstructor.namespace;
    this.resource = objectConstructor.resource;
    this.apiVersionResourceCache = initApiVersionResourceCache(basePath);
    this.kubeApiTimeout = kubeApiTimeout ?? false;
  }

  /**
   * Restart the backoff of every list-watch session of this instance that is
   * recovering from a failure, and run its scheduled retry right away, e.g.
   * when the network is back. Sessions with a healthy watch are untouched.
   */
  public resetRetryState() {
    this.sessions.forEach(resetBackoff => resetBackoff());
  }

  public async list({
    namespace,
    query,
    fetchOptions,
  }: KubeApiListOptions = {}): Promise<T> {
    const url = this.getUrl({ namespace });
    const res = await ky
      .get(url, {
        searchParams: query as URLSearchParams,
        retry: 0,
        ...(fetchOptions || {}),
      })
      .json<T>();

    return res;
  }

  public async listWatch(
    options: KubeApiListWatchOptions<T> = {}
  ): Promise<StopWatchHandler> {
    const { namespace, query, signal, retryFlag = false } = options;
    const url = this.getUrl({ namespace });
    const watchUrl = this.watchWsBasePath
      ? this.getUrl({ namespace }, undefined, true)
      : url;

    // One session for the whole list-watch; retries reuse it instead of
    // recursing, and stop() aborts whatever request is in flight
    let stopped = false;
    // One per attempt: ky never removes its abort listeners, so they would pile
    // up on a signal that lives as long as the session
    let controller: AbortController | undefined;
    let stopCurrent: StopWatchHandler | undefined;
    let retryTimes = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** The watch works again, so the next failure backs off from 1s */
    const markHealthy = () => {
      retryTimes = 0;
    };
    /** See `resetRetryState()`; does nothing while the watch is healthy */
    const resetBackoff = () => {
      retryTimes = 0;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retry();
      }
    };
    const isStopped = () => stopped;
    const stop = () => {
      if (stopped) {
        return;
      }
      stopped = true;
      // The listener is `{ once: true }`, so this only matters when the
      // session ends without the signal aborting
      signal?.removeEventListener('abort', stop);
      controller?.abort();
      clearTimeout(retryTimer);
      this.sessions.delete(resetBackoff);
      stopCurrent?.();
    };
    this.sessions.add(resetBackoff);
    // The caller's abort ends the session like stop(): an established watch
    // no longer sees the session signal, so it has to be stopped explicitly
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener('abort', stop, { once: true });
    }
    /** Reports to the caller, but nothing after stop */
    const deliver = (response: T, event?: WatchEvent) => {
      if (isStopped()) {
        return;
      }
      const result: unknown = options.onResponse?.(response, event);
      // Only a synchronous throw reaches attempt() and stops the watch. An
      // async callback is not awaited, so log its rejection instead of
      // leaving it unhandled
      if (result instanceof Promise) {
        result.catch(error => console.error(error));
      }
      // onResponse may have stopped the session
      if (event && !isStopped()) {
        options.onEvent?.(event);
      }
    };

    const attempt = async (isRetry: boolean): Promise<void> => {
      if (isStopped()) return;
      controller = new AbortController();
      const { signal: attemptSignal } = controller;
      try {
        const response = await this.list({
          namespace,
          query,
          fetchOptions: {
            timeout: this.kubeApiTimeout,
            signal: attemptSignal,
          },
        }).catch(ignoreRequestAbort(attemptSignal));
        if (isStopped() || response === undefined) {
          return;
        }
        const stopWatch = await this.watch(
          watchUrl,
          response,
          deliver,
          scheduleRetry,
          markHealthy,
          attemptSignal
        );
        if (isStopped()) {
          stopWatch();
          return;
        }
        stopCurrent = stopWatch;
      } catch (error) {
        if (!isRetry) {
          // No watch will be returned, so the session is over
          stop();
          throw error;
        }
        // A rejected retry would silently end the retries
        scheduleRetry();
      }
    };
    function retry() {
      retryTimer = undefined;
      // Retire the SDK listener before taking the next snapshot.
      stopCurrent?.();
      stopCurrent = undefined;
      void attempt(true);
    }
    const scheduleRetry = () => {
      if (isStopped() || retryTimer !== undefined) {
        return;
      }
      const delay = Math.min(2 ** retryTimes * 1000, this.maxTimeout);
      retryTimes++;
      retryTimer = setTimeout(retry, delay);
    };

    await attempt(retryFlag);
    return stop;
  }

  private async watch(
    url: string,
    response: T,
    deliver: (response: T, event?: WatchEvent) => void,
    scheduleRetry: () => void,
    markHealthy: () => void,
    signal: AbortSignal
  ): Promise<StopWatchHandler> {
    let { items } = response;
    const stops: Array<() => void> = [];
    /**
     * SDK events can arrive during discovery. Merge them immediately, but
     * publish nothing until setup succeeds and the watch can be stopped.
     */
    let pendingEvents: WatchEvent[] | undefined = [];

    const handleEvent = (event: Readonly<WatchEvent>, isBySdk?: boolean) => {
      if (event.type === 'PING') {
        return;
      }

      informerLog('INFORMER', event);

      const name = event.object.metadata?.name;
      const namespace = event.object.metadata?.namespace;

      // maybe already added by sdk event
      let exist = false;

      switch (event.type) {
        case 'ADDED': {
          items = items
            .map(item => {
              if (
                item.metadata?.name === name &&
                item.metadata?.namespace === namespace
              ) {
                exist = true;
                return event.object;
              }

              return item;
            })
            .concat(exist ? [] : [event.object]);

          break;
        }
        case 'MODIFIED':
          items = items.map(item => {
            if (
              item.metadata?.name === name &&
              item.metadata?.namespace === namespace
            ) {
              return event.object;
            }
            return item;
          });
          break;
        case 'DELETED':
          items = items.filter(
            item =>
              item.metadata?.name !== name ||
              item.metadata?.namespace !== namespace
          );
          break;
        default:
      }

      if (!(exist && isBySdk)) {
        if (pendingEvents) {
          pendingEvents.push(event);
        } else {
          deliver({ ...response, items }, event);
        }
      }
    };

    // client-side watch simulated by applyYaml
    const stopSdk = this.watchBySdk(response, handleEvent);
    stops.push(stopSdk);
    signal.addEventListener('abort', stopSdk, { once: true });

    const stopAll = () => {
      stops.forEach(stop => stop());
    };

    // server-side watch
    try {
      const resource = await this.apiVersionResourceCache
        .resourceByName(this.resourceBasePath, this.resource, signal)
        .catch(ignoreRequestAbort(signal));
      // A cached discovery result skips the signal check; don't open a watch
      // for a list-watch that was stopped meanwhile
      if (signal.aborted) {
        return stopAll;
      }
      const verbs = resource?.verbs || [];
      const supportServerWatch = verbs.includes('watch');

      if (supportServerWatch) {
        if (this.watchWsBasePath) {
          stops.push(
            this.watchByWebsocket(
              url,
              response,
              handleEvent,
              scheduleRetry,
              markHealthy
            )
          );
        } else {
          stops.push(
            this.watchByHttp(
              url,
              response,
              handleEvent,
              scheduleRetry,
              markHealthy
            )
          );
        }
      }
      const buffered = pendingEvents;
      pendingEvents = undefined;
      deliver({ ...response, items });
      for (const event of buffered) {
        deliver({ ...response, items }, event);
      }
      if (!supportServerWatch) {
        // Nothing is left that could fail. Only after delivery: an onResponse
        // that keeps throwing must not reset the backoff of its own retries
        markHealthy();
      }
    } catch (error) {
      // Setup and synchronous callbacks can fail before the caller gets stopAll.
      stopAll();
      throw error;
    } finally {
      signal.removeEventListener('abort', stopSdk);
    }
    return stopAll;
  }

  private watchBySdk(
    response: T,
    handleEvent: (event: WatchEvent, isBySdk: true) => void
  ) {
    const onChange = (params: KubeAPIEvent['change']) => {
      const { type, basePath, items } = params;

      if (basePath !== this.basePath) return;

      items.forEach(object => {
        if (
          object.apiVersion === response.apiVersion &&
          object.kind === response.kind.replace(/List$/g, '')
        ) {
          handleEvent({ type, object }, true);
        }
      });
    };

    event.on('change', onChange);

    return () => {
      event.off('change', onChange);
    };
  }

  private watchByWebsocket(
    url: string,
    res: T,
    handleEvent: (event: WatchEvent) => void,
    scheduleRetry: () => void,
    markHealthy: () => void
  ) {
    const { resourceVersion = '' } = (res as unknown as UnstructuredList)
      .metadata;
    const protocol = location.protocol.includes('https') ? 'wss' : 'ws';
    const socket = new WebSocket(
      url.includes('://')
        ? `${url}?resourceVersion=${resourceVersion}&watch=1`
        : `${protocol}://${location.host}/${url}?resourceVersion=${resourceVersion}&watch=1`
    );
    const health = trackWatchHealth(markHealthy);
    let stopped = false;
    function stop() {
      stopped = true;
      // A socket that is still connecting is closed once it opens
      if (socket.readyState === socket.OPEN) {
        socket.close(3001, 'KUBEAPI_MANUAL_CLOSE');
      }
    }

    socket.addEventListener('open', () => {
      if (stopped) {
        socket.close(3001, 'KUBEAPI_MANUAL_CLOSE');
        return;
      }
      health.connected();
      heartbeat(socket);
    });
    socket.addEventListener('message', function (msg) {
      let event: WatchEvent;
      try {
        event = parseWatchEvent(msg.data);
      } catch (error) {
        informerLog('INFORMER', 'Invalid websocket watch message:', error);
        return;
      }

      heartbeat(socket);
      // PING counts too: the connection is alive
      health.received();
      handleEvent(event);
    });
    socket.addEventListener('close', () => {
      clearTimeout((socket as ExtendedWebsocketClient).pingTimeout);
      if (stopped) {
        return;
      }
      health.disconnected();
      scheduleRetry();
    });

    return stop;
  }

  private watchByHttp(
    url: string,
    res: T,
    handleEvent: (event: WatchEvent) => void,
    scheduleRetry: () => void,
    markHealthy: () => void
  ) {
    const { resourceVersion = '' } = (res as unknown as UnstructuredList)
      .metadata;
    const controller = new AbortController();
    const { signal } = controller;
    const health = trackWatchHealth(markHealthy);

    (async () => {
      try {
        const streamResponse = await ky.get(url, {
          searchParams: {
            watch: 1,
            resourceVersion,
          } as SearchParamsOption,
          timeout: this.kubeApiTimeout,
          signal,
        });
        if (signal.aborted) return;
        const stream = streamResponse.body?.getReader();
        if (!stream) throw new Error('Missing HTTP watch response body');
        health.connected();
        const utf8Decoder = new TextDecoder('utf-8');
        let buffer = '';

        // Keep read errors and aborts inside the same try block as the fetch.
        while (!signal.aborted) {
          const { done, value } = await stream.read();
          if (done || signal.aborted) break;
          buffer += utf8Decoder.decode(value, { stream: true });
          const remainingBuffer = findLine(buffer, line => {
            try {
              const event = parseWatchEvent(line);
              health.received();
              handleEvent(event);
            } catch (error) {
              informerLog('INFORMER', 'Error while parsing', line, '\n', error);
            }
          });

          buffer = remainingBuffer;
        }
      } catch (error) {
        if (signal.aborted) return;
        informerLog('INFORMER', 'watch API error:', error);
      }
      // A server-side EOF also ends the watch and requires a new list.
      if (!signal.aborted) {
        health.disconnected();
        scheduleRetry();
      }
    })();

    return () => controller.abort();
  }

  getUrl(
    { name, namespace }: Partial<ResourceDescriptor> = {},
    query?: Partial<KubeApiQueryParams>,
    watch?: boolean
  ) {
    const resourcePath = createKubeApiURL({
      resourceBasePath: this.resourceBasePath,
      resource: this.resource,
      namespace: namespace || this.namespace,
      name,
    });

    const searchParams = new URLSearchParams(
      this.normalizeQuery(query) as URLSearchParams
    );
    const basePath = watch ? this.watchWsBasePath : this.basePath;

    return (
      basePath + resourcePath + (query ? `?${searchParams.toString()}` : '')
    );
  }

  private normalizeQuery(query: Partial<KubeApiQueryParams> = {}) {
    if (query.labelSelector) {
      query.labelSelector = [query.labelSelector].flat().join(',');
    }

    if (query.fieldSelector) {
      query.fieldSelector = [query.fieldSelector].flat().join(',');
    }

    return query;
  }
}

type KubeSdkOptions = {
  basePath: string;
  fieldManager?: string;
  kubeApiTimeout?: false | number;
};

type KubernetesApiAction =
  | 'create'
  | 'delete'
  | 'patch'
  | 'put'
  | 'read'
  | 'list'
  | 'replace';

type OperationOptions = {
  sync?: boolean;
};

export class KubeSdk {
  private basePath: string;
  private defaultNamespace = 'default';
  private fieldManager?: string;
  private apiVersionResourceCache: ApiVersionResourceCache;
  private kubeApiTimeout?: false | number;

  constructor(
    protected options: KubeSdkOptions,
    private plugins: IProviderPlugin[]
  ) {
    const { basePath, fieldManager, kubeApiTimeout } = options;

    this.options = options;
    this.basePath = basePath;
    this.fieldManager = fieldManager;
    this.apiVersionResourceCache = initApiVersionResourceCache(basePath);
    this.kubeApiTimeout = kubeApiTimeout || 10000;
  }

  public async createyYaml(specs: Unstructured[]) {
    const validSpecs = specs.filter(s => s && s.kind && s.metadata);
    const created: Unstructured[] = [];

    for (const index in validSpecs) {
      const originSpec = validSpecs[index];
      const spec = cloneDeep(originSpec);
      spec.metadata = spec.metadata || {};
      spec.metadata.annotations = spec.metadata.annotations || {};

      const response = await this.create(spec);

      created.push(response as Unstructured);
    }

    if (created.length) {
      event.emit('change', {
        type: 'ADDED',
        basePath: this.basePath,
        items: created,
      });
    }

    return created;
  }

  public async applyYaml(
    specs: Unstructured[],
    strategy: string = 'application/apply-patch+yaml',
    replacePaths?: string[][],
    updateType: 'patch' | 'put' = 'patch'
  ) {
    const validSpecs = specs.filter(s => s && s.kind && s.metadata);

    const restoredSpecs = this.restoreItemsFromPlugins(validSpecs);

    const changed: Unstructured[] = [];
    const updated: Unstructured[] = [];

    for (const index in restoredSpecs) {
      const originSpec = validSpecs[index];
      const spec = cloneDeep(originSpec);
      spec.metadata = spec.metadata || {};
      spec.metadata.annotations = spec.metadata.annotations || {};

      if (
        strategy === 'application/apply-patch+yaml' &&
        updateType === 'patch'
      ) {
        delete spec.metadata?.managedFields;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (spec as any).metadata.resourceVersion;
      }

      const response =
        updateType === 'patch'
          ? await this.patch(spec, strategy, replacePaths?.[index])
          : await this.put(spec);

      updated.push(response as Unstructured);

      changed.push(response as Unstructured);
    }

    if (updated.length) {
      event.emit('change', {
        type: 'MODIFIED',
        basePath: this.basePath,
        items: updated,
      });
    }

    return changed;
  }

  public async deleteYaml(specs: Unstructured[], options?: OperationOptions) {
    const { sync } = options || {};
    const validSpecs = specs.filter(s => s && s.kind && s.metadata);
    const deleted: Status[] = [];
    const deletedItems: Unstructured[] = [];

    for (const spec of validSpecs) {
      spec.metadata = spec.metadata || {};
      spec.metadata.annotations = spec.metadata.annotations || {};
      const response = await this.delete(spec);
      deleted.push(response as Status);
      deletedItems.push(spec);
    }

    if (sync) {
      event.emit('change', {
        type: 'DELETED',
        basePath: this.basePath,
        items: deletedItems,
      });
    }

    return deleted;
  }

  public async getOne(spec: Unstructured): Promise<Unstructured> {
    return this.read(cloneDeep(spec)) as Promise<Unstructured>;
  }

  private async read(spec: K8sObject) {
    const url = await this.specUriPath(spec, 'read');
    const res = await ky
      .get(url, {
        retry: 0,
        timeout: this.kubeApiTimeout,
      })
      .json();

    return res;
  }

  private async create(spec: K8sObject) {
    const url = await this.specUriPath(spec, 'create');
    const res = await ky
      .post(url, {
        retry: 0,
        timeout: this.kubeApiTimeout,
        json: spec,
        searchParams: {
          fieldManager: this.fieldManager || 'refine',
        },
      })
      .json();

    return res;
  }

  private async patch(
    spec: K8sObject,
    strategy: string,
    replacePaths?: string[]
  ) {
    const url = await this.specUriPath(spec, 'patch');
    const json =
      strategy === 'application/json-patch+json'
        ? (replacePaths || []).map(path => ({
            op: 'replace',
            path: '/' + path.split('.').join('/'),
            value: path ? get(spec, path) : spec,
          }))
        : spec;
    const res = await ky
      .patch(url, {
        headers: {
          'Content-Type': strategy,
        },
        timeout: this.kubeApiTimeout,
        retry: 0,
        json,
        searchParams: {
          fieldManager: this.fieldManager || 'refine',
          ...(strategy === 'application/apply-patch+yaml' && { force: true }),
        },
      })
      .json();

    return res;
  }

  private async put(spec: K8sObject) {
    const url = await this.specUriPath(spec, 'put');
    const res = await ky
      .put(url, {
        retry: 0,
        timeout: this.kubeApiTimeout,
        json: spec,
        searchParams: {
          fieldManager: this.fieldManager || 'refine',
        },
      })
      .json();

    return res;
  }

  private async delete(spec: K8sObject) {
    const url = await this.specUriPath(spec, 'delete');
    const res = await ky
      .delete(url, {
        timeout: this.kubeApiTimeout,
        retry: 0,
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'DeleteOptions',
          apiVersion: 'batch/v1',
          propagationPolicy: 'Background',
        }),
      })
      .json();

    return res;
  }

  private async specUriPath(
    spec: K8sObject,
    action: KubernetesApiAction
  ): Promise<string> {
    if (!spec.kind) {
      throw new Error('Required spec property kind is not set');
    }

    spec.apiVersion = spec.apiVersion || 'v1';
    spec.metadata = spec.metadata || {};

    const resource = await this.apiVersionResourceCache.resource(
      spec.apiVersion,
      spec.kind
    );

    if (!resource) {
      throw new Error(
        `Unrecognized API version and kind: ${spec.apiVersion} ${spec.kind}`
      );
    }

    if (resource.namespaced && !spec.metadata.namespace && action !== 'list') {
      spec.metadata.namespace = this.defaultNamespace;
    }

    const parts = [
      this.apiVersionResourceCache.apiVersionPath(spec.apiVersion),
    ];

    if (resource.namespaced && spec.metadata.namespace) {
      parts.push(
        'namespaces',
        encodeURIComponent(String(spec.metadata.namespace))
      );
    }

    parts.push(resource.name);

    if (action !== 'create' && action !== 'list') {
      if (!spec.metadata.name) {
        throw new Error('Required spec property name is not set');
      }

      parts.push(encodeURIComponent(String(spec.metadata.name)));
    }

    return parts.join('/').toLowerCase();
  }

  private restoreItemsFromPlugins(items: Unstructured[]) {
    const result = [];
    for (const item of items) {
      let nextItem = item;
      for (const plugin of this.plugins) {
        nextItem = plugin.restoreItem(nextItem);
      }
      result.push(nextItem);
    }
    return result;
  }
}
