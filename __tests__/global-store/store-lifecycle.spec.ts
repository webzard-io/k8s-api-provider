jest.mock('ky', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
  },
}));

import { GlobalStore, KubeApiFactory } from '../../src/global-store';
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

function makeItem(name: string): Unstructured {
  return { apiVersion: 'v1', kind: 'Namespace', metadata: { name } };
}

/**
 * A KubeApi whose listWatch answers only when the test pushes a response, so
 * ordering between responses and lifecycle calls can be controlled.
 */
function createFakeKubeApi() {
  const calls: FakeCall[] = [];
  const factory = ((_params: unknown) => ({
    listWatch: (options: ListWatchOptions) => {
      const stop = jest.fn();
      calls.push({ options, stop });
      return Promise.resolve(stop);
    },
  })) as unknown as KubeApiFactory;
  return { calls, factory };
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

  it('rejects when the first response cannot be processed, and does not block later get() calls', async () => {
    const processData = jest.fn(async (data: UnstructuredList) => {
      throw new Error('plugin boom');
    });
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const failed = store.get('namespaces').catch(error => error);
    calls[0].options.onResponse(makeList('a'));

    const error = await failed;
    expect((error as Error).message).toBe('plugin boom');
    expect(calls[0].options.signal.aborted).toBe(true);

    processData.mockImplementation(async data => data);
    const next = store.get('namespaces');
    expect(calls).toHaveLength(2);
    calls[1].options.onResponse(makeList('retried'));
    await expect(next).resolves.toMatchObject({
      items: [{ metadata: { name: 'retried' } }],
    });
  });

  it('logs instead of rejecting when a later response cannot be processed', async () => {
    let fail = false;
    const processData = jest.fn(async (data: UnstructuredList) => {
      if (fail) {
        throw new Error('later boom');
      }
      return data;
    });
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore({ apiUrl: '/api', kubeApiFactory: factory }, [
      makePlugin({ processData }),
    ]);

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    fail = true;
    calls[0].options.onResponse(makeList('b'));
    await flush();

    expect(consoleError).toHaveBeenCalled();
    // The earlier snapshot is kept
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a' } }],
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

  it('applies a MODIFIED event of an item that is in the store', async () => {
    const { calls, factory } = createFakeKubeApi();
    const store = new GlobalStore(
      { apiUrl: '/api', kubeApiFactory: factory },
      []
    );

    const pending = store.get('namespaces');
    calls[0].options.onResponse(makeList('a'));
    await pending;

    const modified = {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: 'a', labels: { changed: 'true' } },
    } as Unstructured;
    calls[0].options.onResponse(
      { ...makeList('a'), items: [modified] },
      { type: 'MODIFIED', object: modified }
    );
    await flush();

    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'a', labels: { changed: 'true' } } }],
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

  it('does not notify an older event whose list finishes processing after a newer one', async () => {
    let releaseOlder!: () => void;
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

    processData.mockImplementationOnce(
      data =>
        new Promise<UnstructuredList>(resolve => {
          releaseOlder = () => resolve(data);
        })
    );
    const older: WatchEvent = { type: 'ADDED', object: makeItem('older') };
    const newer: WatchEvent = { type: 'ADDED', object: makeItem('newer') };
    calls[0].options.onResponse(makeList('older'), older);
    calls[0].options.onResponse(makeList('newer'), newer);
    await flush();

    releaseOlder();
    await flush();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(newer);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'newer' } }],
    });
  });

  it('does not notify an older event whose processItem finishes after a newer one is stored', async () => {
    let releaseOlder!: () => void;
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

    processItem.mockImplementationOnce(
      item =>
        new Promise<Unstructured>(resolve => {
          releaseOlder = () => resolve(item);
        })
    );
    const older: WatchEvent = { type: 'ADDED', object: makeItem('older') };
    const newer: WatchEvent = { type: 'ADDED', object: makeItem('newer') };
    calls[0].options.onResponse(makeList('older'), older);
    calls[0].options.onResponse(makeList('newer'), newer);
    await flush();

    releaseOlder();
    await flush();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(newer);
    await expect(store.get('namespaces')).resolves.toMatchObject({
      items: [{ metadata: { name: 'newer' } }],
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
});
