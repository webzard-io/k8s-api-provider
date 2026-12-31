import { MetaQuery } from '@refinedev/core';
import {
  KubeApi,
  UnstructuredList,
  WatchEvent,
  StopWatchHandler,
  Unstructured,
} from './kube-api';
import { IProviderPlugin } from './plugin';
import { genResourceId } from './utils/gen-resource-id';
import { ObjectEventTracker } from './utils/object-event-tracker';

export enum RequestMode {
  /**
   * Skip the stored list and start a new list-watch. A watch started by an
   * earlier request of the same resource keeps running next to the new one
   * until `destroy()`, and both write the store.
   */
  NetworkOnly = 'network-only',
}

export function getObjectConstructor(resource: string, meta?: MetaQuery) {
  return meta?.resourceBasePath
    ? {
        resourceBasePath: meta?.resourceBasePath,
        resource: meta?.k8sResource || resource,
      }
    : {
        resourceBasePath: '/api/v1',
        resource: 'namespaces',
      };
}

export type KubeApiFactory = (params: {
  basePath: string;
  watchWsBasePath?: string;
  objectConstructor: ReturnType<typeof getObjectConstructor>;
  kubeApiTimeout?: false | number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
}) => KubeApi<any>;

export interface GlobalStoreInitParams {
  apiUrl: string;
  watchWsApiUrl?: string;
  prefix?: string;
  fieldManager?: string;
  kubeApiTimeout?: false | number;
  plugins?: IProviderPlugin[];
  kubeApiFactory?: KubeApiFactory;
}
export interface CancelQueriesParams {
  queryKeys?: string[];
}

const DESTROYED_REASON = 'GlobalStore has been destroyed';

function createCancelledError() {
  const error = new Error('GlobalStore query has been cancelled');
  error.name = 'AbortError';
  return error;
}

interface PendingRequest {
  resource: string;
  meta?: MetaQuery;
  promise: Promise<unknown>;
  /** Abort and reject the request, drop it from the cache, stop its watch */
  abandon: (reason: unknown) => void;
}

export class GlobalStore {
  private _apiUrl = '';
  private watchWsApiUrl?: string;
  prefix?: string;
  fieldManager?: string;

  private _isDestroyed = false;
  /**
   * Bumped by `init()` and `destroy()`; responses of requests from an older
   * generation are dropped, e.g. after `init()` points the store at another
   * cluster.
   */
  private generation = 0;
  private store = new Map<string, UnstructuredList>();
  private requestsCache: PendingRequest[] = [];
  private subscribers = new Map<string, ((data: WatchEvent) => void)[]>();
  private stopWatchHandlers = new Set<StopWatchHandler>();
  private _kubeApiTimeout?: false | number;
  private kubeApiFactory: KubeApiFactory;

  constructor(
    params: GlobalStoreInitParams,
    public plugins: IProviderPlugin[]
  ) {
    this.kubeApiFactory =
      params.kubeApiFactory || (apiParams => new KubeApi(apiParams));
    this.init(params);
  }

  get apiUrl() {
    return this._apiUrl;
  }

  get kubeApiTimeout() {
    return this._kubeApiTimeout;
  }
  get isDestroyed() {
    return this._isDestroyed;
  }
  // clear cache request
  removeCacheRequest(targetPromise: Promise<unknown>) {
    const cacheRequestIndex = this.requestsCache.findIndex(f => {
      return f.promise === targetPromise;
    });
    if (cacheRequestIndex > -1) {
      this.requestsCache.splice(cacheRequestIndex, 1);
    }
  }

  get<T = UnstructuredList>(resource: string, meta?: MetaQuery): Promise<T> {
    if (this._isDestroyed) {
      return Promise.reject(DESTROYED_REASON);
    }

    if (this.store.has(resource) && meta?.mode !== RequestMode.NetworkOnly) {
      // return cached data
      return new Promise(resolve => {
        resolve(this.store.get(resource)! as unknown as T);
      });
    }

    const cacheRequest = this.requestsCache.find(f => {
      // TODO: Its supposed to be strictly comparison of query path
      return (
        f.resource === resource &&
        f.meta?.resourceBasePath === meta?.resourceBasePath
      );
    });

    // return cached fetching request
    if (cacheRequest) {
      return cacheRequest.promise as Promise<T>;
    }

    const generation = this.generation;
    // Aborted once the request is given up before resolving (failed, cancelled
    // or destroyed): the next get() starts a new one
    const controller = new AbortController();
    /** Nothing of this request may reach the store or subscribers anymore */
    const isDropped = () =>
      controller.signal.aborted || generation !== this.generation;
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    let resolved = false;
    let stopWatch: StopWatchHandler | undefined;
    const abandon = (reason: unknown) => {
      if (resolved || controller.signal.aborted) {
        return;
      }
      controller.abort();
      if (stopWatch) {
        stopWatch();
        this.stopWatchHandlers.delete(stopWatch);
      }
      this.removeCacheRequest(promise);
      reject(reason);
    };
    // cache the promise
    this.requestsCache.push({ resource, meta, promise, abandon });

    let responseSeq = 0;
    let storedSeq = 0;
    let eventTracker = new ObjectEventTracker();
    let pendingList: UnstructuredList | undefined;
    const onResponse = async (res: UnstructuredList, event?: WatchEvent) => {
      if (isDropped()) {
        return;
      }
      /**
       * A relist starts a new watch even when the request stays alive. Its
       * membership takes effect before plugins finish processing the list.
       */
      if (!event) {
        eventTracker = new ObjectEventTracker();
        pendingList = res;
      }
      const tracker = eventTracker;
      const isObsolete = () => isDropped() || tracker !== eventTracker;
      const seq = ++responseSeq;
      const trackedEvent = event && tracker.begin(event, seq);
      if (event && !trackedEvent) {
        return;
      }

      try {
        let processedRes: UnstructuredList;
        try {
          processedRes = await this.processList(res);
        } catch (error) {
          if (isObsolete()) {
            return;
          }
          if (resolved) {
            // Keep the previous snapshot and drop the event: plugins run
            // processItem inside processData, so there is no partial result to
            // store, and the next response reprocesses the whole list
            console.error(error);
          } else {
            // Otherwise the pending promise would block later get() calls
            abandon(error);
          }
          return;
        }
        // Plugins may await other resources; the store can change meanwhile
        if (isObsolete()) {
          return;
        }

        // Checked before resolving, so get() never returns a list the store
        // refused
        if (
          trackedEvent &&
          !trackedEvent.canStore(pendingList ?? this.store.get(resource))
        ) {
          return;
        }
        if (!resolved) {
          resolved = true;
          resolve(processedRes as unknown as T);
          this.removeCacheRequest(promise);
        }

        // Each response is a full snapshot and a newer one can finish processing
        // first; an older one must not overwrite it. The newer snapshot already
        // includes this event, so the event is still notified below
        if (seq > storedSeq) {
          storedSeq = seq;
          pendingList = undefined;
          this.store.set(resource, processedRes);
        }
        if (!event) {
          return;
        }
        try {
          await this.processItem(event.object);
        } catch (error) {
          console.error(error);
        }
        if (!isObsolete() && trackedEvent?.claimNotify()) {
          this.notify(resource, event);
        }
      } finally {
        trackedEvent?.end();
      }
    };

    try {
      this.kubeApiFactory({
        basePath: this._apiUrl,
        watchWsBasePath: this.watchWsApiUrl,
        objectConstructor: getObjectConstructor(resource, meta),
        kubeApiTimeout: this.kubeApiTimeout,
      })
        .listWatch({
          namespace: meta?.namespace,
          onResponse,
          signal: controller.signal,
        })
        .then(stop => {
          if (isDropped()) {
            stop?.();
            return;
          }
          stopWatch = stop;
          this.stopWatchHandlers.add(stop);
        })
        .catch(abandon);
    } catch (error) {
      // A custom kubeApiFactory can throw synchronously
      abandon(error);
    }

    return promise;
  }

  subscribe(resource: string, onEvent: (data: WatchEvent) => void) {
    if (!this.subscribers.has(resource)) {
      this.subscribers.set(resource, []);
    }

    this.subscribers.get(resource)!.push(onEvent);

    return () => {
      const handlers = this.subscribers.get(resource)!;
      this.subscribers.set(
        resource,
        handlers?.filter(h => h !== onEvent) || []
      );
    };
  }

  private notify(resource: string, data: WatchEvent) {
    const subscribers = this.subscribers.get(resource);
    if (subscribers) {
      for (const subscriber of subscribers) {
        subscriber(data);
      }
    }
  }

  publish(resource: string, data: WatchEvent) {
    this.notify(resource, data);
  }

  init(params: GlobalStoreInitParams) {
    this.destroy();
    const {
      apiUrl,
      watchWsApiUrl,
      prefix,
      fieldManager,
      kubeApiTimeout,
      plugins,
      kubeApiFactory,
    } = params;

    if (kubeApiFactory) {
      this.kubeApiFactory = kubeApiFactory;
    }

    this._isDestroyed = false;
    this.store = new Map();
    this.subscribers = new Map();
    this._apiUrl = apiUrl;
    this.watchWsApiUrl = watchWsApiUrl;
    this.prefix = prefix;
    this.fieldManager = fieldManager;
    this._kubeApiTimeout = kubeApiTimeout;
    this.loadPlugins(plugins);
  }
  loadPlugins(plugins?: IProviderPlugin[]) {
    if (plugins) {
      this.plugins = plugins;
      this.plugins.forEach(plugin => plugin.init(this));
    }
  }
  private async processList(list: UnstructuredList) {
    let nextList = list;
    nextList.items.forEach(item => {
      item.id = genResourceId(item);
    });
    for (const plugin of this.plugins) {
      nextList = await plugin.processData(nextList);
    }
    return nextList;
  }

  private async processItem(item: Unstructured) {
    let nextItem = item;
    nextItem.id = genResourceId(item);
    for (const plugin of this.plugins) {
      nextItem = await plugin.processItem(nextItem);
    }
    return nextItem;
  }

  restoreItem(item: Unstructured): Unstructured {
    let nextItem = item;
    // restore in reversed order
    for (const plugin of [...this.plugins].reverse()) {
      nextItem = plugin.restoreItem(nextItem);
    }
    return nextItem;
  }

  restoreData(list: UnstructuredList): UnstructuredList {
    let nextList = list;
    // restore in reversed order
    for (const plugin of [...this.plugins].reverse()) {
      nextList = plugin.restoreData(nextList);
    }
    return nextList;
  }

  destroy() {
    this.generation++;
    this._isDestroyed = true;
    // Pending requests must not be handed to get() calls after the next init()
    const pendingRequests = this.requestsCache;
    this.requestsCache = [];
    for (const request of pendingRequests) {
      request.abandon(DESTROYED_REASON);
    }
    for (const stopWatch of this.stopWatchHandlers) {
      stopWatch?.();
    }
    this.stopWatchHandlers.clear();
    this.store.clear();
    this.subscribers.clear();
  }

  /**
   * Abort in-flight requests with an `AbortError`; the next `get()` starts a
   * new request. Watches of settled requests keep running until `destroy()`.
   */
  cancelQueries(params?: CancelQueriesParams) {
    const cancelled = this.requestsCache.filter(
      request =>
        !params?.queryKeys || params.queryKeys.includes(request.resource)
    );
    for (const request of cancelled) {
      request.abandon(createCancelledError());
    }
  }
}
