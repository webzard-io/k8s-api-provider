jest.mock('ky', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
  },
}));

import {
  GlobalStore,
  KubeApiFactory,
  RequestMode,
} from '../../src/global-store';
import { IProviderPlugin } from '../../src/plugin';
import { Unstructured, UnstructuredList, WatchEvent } from '../../src/kube-api';

type ListWatchOptions = {
  namespace?: string;
  query?: unknown;
  onResponse: (res: UnstructuredList, event?: WatchEvent) => void;
  onEvent: (event: WatchEvent) => void;
  signal: AbortSignal;
  retryFlag?: boolean;
};

type FakeCall = {
  options: ListWatchOptions;
  stop: jest.Mock;
  /** Settles listWatch() when it was created with `deferStop` */
  resolveStop: () => void;
};

function makeList(name: string): UnstructuredList {
  return {
    apiVersion: 'v1',
    kind: 'NamespaceList',
    metadata: {},
    items: [
      { apiVersion: 'v1', kind: 'Namespace', metadata: { name } },
    ] as unknown as Unstructured[],
  };
}

function makeItem(name: string, labels?: Record<string, string>): Unstructured {
  return {
    id: name,
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name, labels },
  };
}

function listOf(...items: Unstructured[]): UnstructuredList {
  return { apiVersion: 'v1', kind: 'NamespaceList', metadata: {}, items };
}

/**
 * A KubeApi whose listWatch answers only when the test pushes a response, so
 * ordering between responses and lifecycle calls can be controlled. With
 * `deferStop`, listWatch() settles only when the test calls `resolveStop`.
 */
function createFakeKubeApi({ deferStop = false } = {}) {
  const calls: FakeCall[] = [];
  const factory = ((_params: unknown) => ({
    listWatch: (options: ListWatchOptions) => {
      const stop = jest.fn();
      let resolveStop = () => {};
      const settled = deferStop
        ? new Promise<jest.Mock>(resolve => {
            resolveStop = () => resolve(stop);
          })
        : Promise.resolve(stop);
      calls.push({ options, stop, resolveStop });
      return settled;
    },
  })) as unknown as KubeApiFactory;
  return { calls, factory };
}

/** A plugin hook that waits until the test calls `release` */
function deferred<T>() {
  let release!: () => void;
  const hook = (value: T) =>
    new Promise<T>(resolve => {
      release = () => resolve(value);
    });
  return { hook, release: () => release() };
}

function makePlugin(overrides: Partial<IProviderPlugin> = {}): IProviderPlugin {
  return {
    init: jest.fn(),
    processData: jest.fn(async (data: UnstructuredList) => data),
    processItem: jest.fn(async (item: Unstructured) => item),
    restoreData: jest.fn((data: UnstructuredList) => data),
    restoreItem: jest.fn((item: Unstructured) => item),
    ...overrides,
  } as IProviderPlugin;
}

/** Let the microtask queue drain (plugin hooks and promise callbacks) */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('GlobalStore lifecycle', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.clearAllMocks();
  });

  it('rejects get() after destroy()', async () => {
    const { factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    store.destroy();

    expect(store.isDestroyed).toBe(true);
    await expect(store.get('namespaces')).rejects.toBe(
      'GlobalStore has been destroyed'
    );
  });

  it('aborts and rejects pending requests on destroy(), and re-requests after init()', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces').catch(error => error);
    expect(calls).toHaveLength(1);

    store.destroy();

    expect(calls[0].options.signal.aborted).toBe(true);
    expect(await pending).toBe('GlobalStore has been destroyed');

    store.init({ apiUrl: '/api-b', kubeApiFactory: factory });
    const next = store.get('namespaces');
    expect(calls).toHaveLength(2);

    calls[1].options.onResponse(makeList('from-b'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'from-b' } }],
    });
  });

  it('drops responses of a previous generation after init() re-points the store', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api-a', kubeApiFactory: factory },
      []
    );

    store.get('namespaces').catch(() => undefined);
    store.init({ apiUrl: '/api-b', kubeApiFactory: factory });
    const next = store.get('namespaces');
    expect(calls).toHaveLength(2);

    // The previous cluster's list arrives late
    calls[0].options.onResponse(makeList('from-a'));
    await flush();

    calls[1].options.onResponse(makeList('from-b'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'from-b' } }],
    });

    // Its watch keeps delivering the previous cluster's events: still dropped
    calls[0].options.onResponse(makeList('from-a-again'), {
      type: 'ADDED',
      object: makeItem('from-a-again'),
    });
    await flush();

    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'from-b' } }],
    });
  });

  it('cancelQueries() aborts matching requests with AbortError and the next get() re-requests', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const cancelled = store.get('namespaces').catch(error => error);
    store.cancelQueries({ queryKeys: ['namespaces'] });

    expect(calls[0].options.signal.aborted).toBe(true);
    const error = await cancelled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('AbortError');

    store.get('namespaces');
    expect(calls).toHaveLength(2);
  });

  it('cancelQueries() leaves other resources alone', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const other = store.get('sfsclusters').catch(error => error);
    const cancelled = store.get('namespaces').catch(error => error);
    store.cancelQueries({ queryKeys: ['namespaces'] });

    expect(calls[0].options.signal.aborted).toBe(false);
    expect((await cancelled).name).toBe('AbortError');

    calls[0].options.onResponse(makeList('kept'));
    await expect(other).resolves.toMatchObject({
      items: [{ metadata: { name: 'kept' } }],
    });
  });

  it('keeps the watch of a settled request running after cancelQueries(), until destroy()', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    store.cancelQueries();
    expect(calls[0].stop).not.toHaveBeenCalled();

    store.destroy();
    expect(calls[0].stop).toHaveBeenCalled();
  });

  it('stops every watch of a resource on destroy()', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const first = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await first;

    // Starts a second watch next to the first one
    const refreshed = store.get('namespaces', {
      mode: RequestMode.NetworkOnly,
    });
    calls[1].options.onResponse(makeList('b'));
    await refreshed;
    await flush();

    store.destroy();
    expect(calls[0].stop).toHaveBeenCalledTimes(1);
    expect(calls[1].stop).toHaveBeenCalledTimes(1);
  });

  it('rejects when the first response cannot be processed, and does not block later get() calls', async () => {
    const processData = jest
      .fn(async (data: UnstructuredList) => data)
      .mockRejectedValueOnce(new Error('plugin boom'));
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const failed = store.get('namespaces').catch(error => error);
    calls[0].options.onResponse(makeList('a'));

    const error = await failed;
    expect((error as Error).message).toBe('plugin boom');
    expect(calls[0].options.signal.aborted).toBe(true);

    const next = store.get('namespaces');
    expect(calls).toHaveLength(2);
    calls[1].options.onResponse(makeList('retried'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'retried' } }],
    });
  });

  it('keeps the newer snapshot when an older response finishes processing later', async () => {
    let releaseFirst!: () => void;
    const processData = jest
      .fn()
      .mockImplementationOnce(
        async (data: UnstructuredList) =>
          new Promise(resolve => {
            releaseFirst = () => resolve(data);
          })
      )
      .mockImplementation(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('older'));
    calls[0].options.onResponse(makeList('newer'));

    await expect(pending).resolves.toMatchObject({
      items: [{ metadata: { name: 'newer' } }],
    });

    releaseFirst();
    await flush();

    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'newer' } }],
    });
  });

  it('drops a MODIFIED event of an item that is not in the store', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    // The item was deleted by a newer state; a late MODIFIED must not add it back
    calls[0].options.onResponse(makeList('b'), {
      type: 'MODIFIED',
      object: makeItem('b'),
    });
    await flush();

    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a' } }],
    });
  });

  it('keeps a fast MODIFIED while the preceding ADDED is still processing', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);
    const pending = store.get('namespaces');
    const { onResponse } = calls[0].options;
    onResponse(listOf());
    await pending;
    const listener = jest.fn();
    store.subscribe('namespaces', listener);
    const slow = deferred<UnstructuredList>();
    processData.mockImplementationOnce(slow.hook);
    const added = makeItem('a', { rev: '1' });
    const updated = makeItem('a', { rev: '2' });
    onResponse(listOf(added), { type: 'ADDED', object: added });
    onResponse(listOf(updated), { type: 'MODIFIED', object: updated });
    await flush();
    slow.release();
    await flush();
    await expect(store.get('namespaces')).resolves.toEqual(listOf(updated));
    expect(listener.mock.calls).toEqual([
      [{ type: 'MODIFIED', object: updated }],
    ]);
    store.destroy();
  });

  it('rejects stale updates during deletion and accepts a new object with the same name', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);
    const pending = store.get('namespaces');
    const { onResponse } = calls[0].options;
    const original = makeItem('a');
    onResponse(listOf(original));
    await pending;
    const listener = jest.fn();
    store.subscribe('namespaces', listener);
    const slow = deferred<UnstructuredList>();
    processData.mockImplementationOnce(slow.hook);
    onResponse(listOf(), { type: 'DELETED', object: original });
    onResponse(listOf(original), { type: 'MODIFIED', object: original });
    await flush();
    expect(listener).not.toHaveBeenCalled();
    const replacement = makeItem('a', { rev: 'new' });
    onResponse(listOf(replacement), { type: 'ADDED', object: replacement });
    await flush();
    slow.release();
    await flush();
    await expect(store.get('namespaces')).resolves.toEqual(listOf(replacement));
    expect(listener.mock.calls).toEqual([
      [{ type: 'ADDED', object: replacement }],
    ]);
    store.destroy();
  });

  it('applies a MODIFIED event while the store is still empty', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    // A watch event can be delivered before the first list response is stored
    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('early'), {
      type: 'MODIFIED',
      object: makeItem('early'),
    });
    await pending;

    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'early' } }],
    });
  });

  it('isolates a recreated object from a deletion still processing before a relist', async () => {
    const deletion = deferred<Unstructured>();
    const processItem = jest
      .fn(async (item: Unstructured) => item)
      .mockImplementationOnce(deletion.hook);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processItem }),
    ]);
    const pending = store.get('namespaces');
    const { onResponse } = calls[0].options;
    const original = makeItem('a', { rev: 'old' });
    onResponse(listOf(original));
    await pending;
    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    onResponse(listOf(), { type: 'DELETED', object: original });
    await flush();
    onResponse(listOf(makeItem('a', { rev: 'new' })));
    await flush();
    const updated = makeItem('a', { rev: 'updated' });
    onResponse(listOf(updated), { type: 'MODIFIED', object: updated });
    await flush();
    deletion.release();
    await flush();

    await expect(store.get('namespaces')).resolves.toEqual(listOf(updated));
    expect(listener.mock.calls).toEqual([
      [{ type: 'MODIFIED', object: updated }],
    ]);
    store.destroy();
  });

  it.each(['added', 'removed'])(
    'checks a fast MODIFIED against a pending relist that %s the object',
    async change => {
      const processData = jest.fn(async (data: UnstructuredList) => data);
      const { calls, factory } = createFakeKubeApi();
      const store = new GlobalStore(
        { apiUrl: '/api', kubeApiFactory: factory },
        [makePlugin({ processData })]
      );
      const pending = store.get('namespaces');
      const { onResponse } = calls[0].options;
      const added = change === 'added';
      const original = makeItem('a');
      onResponse(added ? listOf() : listOf(original));
      await pending;
      const listener = jest.fn();
      store.subscribe('namespaces', listener);

      const relist = deferred<UnstructuredList>();
      processData.mockImplementationOnce(relist.hook);
      onResponse(added ? listOf(original) : listOf());
      const updated = makeItem('a', { rev: 'updated' });
      const event: WatchEvent = { type: 'MODIFIED', object: updated };
      onResponse(listOf(updated), event);
      await flush();
      relist.release();
      await flush();

      await expect(store.get('namespaces')).resolves.toEqual(
        added ? listOf(updated) : listOf()
      );
      expect(listener.mock.calls).toEqual(added ? [[event]] : []);
      store.destroy();
    }
  );

  it('still notifies subscribers when processItem fails on an event', async () => {
    const processItem = jest.fn(async (item: Unstructured) => item);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processItem }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    processItem.mockImplementationOnce(async () => {
      throw new Error('item boom');
    });
    const event: WatchEvent = { type: 'ADDED', object: makeItem('b') };
    calls[0].options.onResponse(makeList('b'), event);
    await flush();

    expect(consoleError).toHaveBeenCalled();
    expect(listener).toHaveBeenCalledWith(event);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'b' } }],
    });
  });

  it('does not notify an older event of an object whose list finishes processing after a newer one', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    const slow = deferred<UnstructuredList>();
    processData.mockImplementationOnce(slow.hook);
    const older: WatchEvent = {
      type: 'MODIFIED',
      object: makeItem('a', { rev: 'older' }),
    };
    const newer: WatchEvent = {
      type: 'MODIFIED',
      object: makeItem('a', { rev: 'newer' }),
    };
    calls[0].options.onResponse(listOf(older.object), older);
    calls[0].options.onResponse(listOf(newer.object), newer);
    await flush();

    slow.release();
    await flush();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(newer);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a', labels: { rev: 'newer' } } }],
    });
  });

  it('does not notify an older event of an object whose processItem finishes after a newer one', async () => {
    const processItem = jest.fn(async (item: Unstructured) => item);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processItem }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    const slow = deferred<Unstructured>();
    processItem.mockImplementationOnce(slow.hook);
    const older: WatchEvent = {
      type: 'MODIFIED',
      object: makeItem('a', { rev: 'older' }),
    };
    const newer: WatchEvent = {
      type: 'MODIFIED',
      object: makeItem('a', { rev: 'newer' }),
    };
    calls[0].options.onResponse(listOf(older.object), older);
    calls[0].options.onResponse(listOf(newer.object), newer);
    await flush();

    slow.release();
    await flush();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(newer);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a', labels: { rev: 'newer' } } }],
    });
  });

  it('notifies events of different objects delivered in the same tick', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    // e.g. several lines of one HTTP watch chunk, or applyYaml([b, c])
    const first: WatchEvent = { type: 'ADDED', object: makeItem('b') };
    const second: WatchEvent = { type: 'ADDED', object: makeItem('c') };
    calls[0].options.onResponse(listOf(makeItem('a'), first.object), first);
    calls[0].options.onResponse(
      listOf(makeItem('a'), first.object, second.object),
      second
    );
    await flush();

    expect(listener.mock.calls).toEqual([[first], [second]]);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [
        { metadata: { name: 'a' } },
        { metadata: { name: 'b' } },
        { metadata: { name: 'c' } },
      ],
    });
  });

  it('notifies an event of another object even when its older list is not stored', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    const slow = deferred<UnstructuredList>();
    processData.mockImplementationOnce(slow.hook);
    const first: WatchEvent = { type: 'ADDED', object: makeItem('b') };
    const second: WatchEvent = { type: 'ADDED', object: makeItem('c') };
    calls[0].options.onResponse(listOf(makeItem('a'), first.object), first);
    calls[0].options.onResponse(
      listOf(makeItem('a'), first.object, second.object),
      second
    );
    await flush();

    slow.release();
    await flush();

    expect(listener.mock.calls).toEqual([[second], [first]]);
    // The newer list already contains the older event's object
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [
        { metadata: { name: 'a' } },
        { metadata: { name: 'b' } },
        { metadata: { name: 'c' } },
      ],
    });
  });

  it('keeps the previous snapshot without notifying when processItem fails inside processData', async () => {
    let failOn: string | undefined;
    const processItem = jest.fn(async (item: Unstructured) => {
      if (item.metadata?.name === failOn) {
        throw new Error('model init boom');
      }
      return item;
    });
    // The shape of the SFS model and relation plugins
    const processData = jest.fn(async (data: UnstructuredList) => ({
      ...data,
      items: await Promise.all(data.items.map(item => processItem(item))),
    }));
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData, processItem }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    failOn = 'b';
    calls[0].options.onResponse(makeList('b'), {
      type: 'ADDED',
      object: makeItem('b'),
    });
    await flush();

    expect(consoleError).toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(calls[0].stop).not.toHaveBeenCalled();
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a' } }],
    });

    // The next response reprocesses the whole list
    failOn = undefined;
    const next: WatchEvent = { type: 'ADDED', object: makeItem('c') };
    calls[0].options.onResponse(makeList('c'), next);
    await flush();

    expect(listener).toHaveBeenCalledWith(next);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'c' } }],
    });
  });

  it('rejects instead of leaving a pending request when kubeApiFactory throws', async () => {
    const { calls, factory } = createFakeKubeApi();
    let broken = true;
    const kubeApiFactory: KubeApiFactory = params => {
      if (broken) {
        throw new Error('factory boom');
      }
      return factory(params);
    };
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory }, []);

    await expect(store.get('namespaces')).rejects.toThrow('factory boom');

    broken = false;
    const next = store.get('namespaces');
    expect(calls).toHaveLength(1);
    calls[0].options.onResponse(makeList('a'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'a' } }],
    });
  });

  it('does not resolve a network-only request with a MODIFIED event the store refuses', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const first = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await first;

    const refreshed = store.get('namespaces', {
      mode: RequestMode.NetworkOnly,
    });
    expect(calls).toHaveLength(2);
    const onResolved = jest.fn();
    refreshed.then(onResolved);

    // An sdk event can arrive before the first list of the new request
    calls[1].options.onResponse(listOf(makeItem('x')), {
      type: 'MODIFIED',
      object: makeItem('x'),
    });
    await flush();
    expect(onResolved).not.toHaveBeenCalled();

    calls[1].options.onResponse(makeList('x'));
    await expect(refreshed).resolves.toMatchObject({
      items: [{ metadata: { name: 'x' } }],
    });
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'x' } }],
    });
  });

  it('drops an event whose processData is still running when init() re-points the store', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => data);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api-a', kubeApiFactory: factory },
      [makePlugin({ processData })]
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const slow = deferred<UnstructuredList>();
    processData.mockImplementationOnce(slow.hook);
    calls[0].options.onResponse(makeList('stale'), {
      type: 'ADDED',
      object: makeItem('stale'),
    });

    store.init({ apiUrl: '/api-b', kubeApiFactory: factory });
    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    slow.release();
    await flush();

    expect(listener).not.toHaveBeenCalled();
    // Nothing was stored for the new generation, so get() requests again
    const next = store.get('namespaces');
    expect(calls).toHaveLength(2);
    calls[1].options.onResponse(makeList('from-b'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'from-b' } }],
    });
  });

  it('does not notify an event whose processItem is still running when init() re-points the store', async () => {
    const processItem = jest.fn(async (item: Unstructured) => item);
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api-a', kubeApiFactory: factory },
      [makePlugin({ processItem })]
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const slow = deferred<Unstructured>();
    processItem.mockImplementationOnce(slow.hook);
    calls[0].options.onResponse(makeList('stale'), {
      type: 'ADDED',
      object: makeItem('stale'),
    });
    await flush();

    store.init({ apiUrl: '/api-b', kubeApiFactory: factory });
    const listener = jest.fn();
    store.subscribe('namespaces', listener);

    slow.release();
    await flush();

    expect(listener).not.toHaveBeenCalled();
  });

  it('stops a watch that is set up only after destroy()', async () => {
    const { calls, factory } = createFakeKubeApi({ deferStop: true });
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces').catch(error => error);
    store.destroy();
    expect(await pending).toBe('GlobalStore has been destroyed');

    calls[0].resolveStop();
    await flush();
    expect(calls[0].stop).toHaveBeenCalledTimes(1);

    // It is not kept for the next destroy()
    store.init({ apiUrl: '/api', kubeApiFactory: factory });
    store.destroy();
    expect(calls[0].stop).toHaveBeenCalledTimes(1);
  });

  it('stops a watch that is set up only after cancelQueries()', async () => {
    const { calls, factory } = createFakeKubeApi({ deferStop: true });
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces').catch(error => error);
    store.cancelQueries();
    expect((await pending).name).toBe('AbortError');

    calls[0].resolveStop();
    await flush();
    expect(calls[0].stop).toHaveBeenCalledTimes(1);

    // It is not kept for destroy()
    store.destroy();
    expect(calls[0].stop).toHaveBeenCalledTimes(1);
  });
});
