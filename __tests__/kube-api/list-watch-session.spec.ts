jest.mock('ky', () => ({
  __esModule: true,
  default: {
    delete: jest.fn(),
    get: jest.fn(),
    patch: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
  },
}));

import ky from 'ky';
import {
  KubeApi,
  KubeSdk,
  Unstructured,
  UnstructuredList,
} from '../../src/kube-api';

const mockedKy = ky as unknown as {
  get: jest.Mock;
  post: jest.Mock;
};

const ns = (name: string): Unstructured =>
  ({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name },
  } as unknown as Unstructured);

const nsList: UnstructuredList = {
  apiVersion: 'v1',
  kind: 'NamespaceList',
  metadata: {},
  items: [ns('initial')],
};

function jsonResponse(data: unknown) {
  return { json: () => Promise.resolve(data) };
}

function rejectedResponse(error: Error) {
  return { json: () => Promise.reject(error) };
}

function discovery(verbs: string[]) {
  return {
    resources: [
      {
        name: 'namespaces',
        kind: 'Namespace',
        namespaced: false,
        verbs,
      },
    ],
  };
}

function createDeferredJson<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { response: { json: () => promise }, resolve, reject };
}

/**
 * What `KubeApi.listWatch` needs from an AbortSignal; `abort()` drives it the
 * way the browser would.
 */
function createFakeSignal() {
  const listeners = new Set<() => void>();
  const signal = {
    aborted: false,
    addEventListener: jest.fn((_type: string, listener: () => void) => {
      listeners.add(listener);
    }),
    removeEventListener: jest.fn((_type: string, listener: () => void) => {
      listeners.delete(listener);
    }),
  };
  const abort = () => {
    signal.aborted = true;
    for (const listener of listeners) {
      listener();
    }
  };
  return { signal: signal as unknown as AbortSignal, abort, listeners };
}

function makeApi(basePath: string) {
  return new KubeApi<UnstructuredList>({
    basePath,
    objectConstructor: {
      resourceBasePath: '/api/v1',
      resource: 'namespaces',
    },
  });
}

describe('KubeApi.listWatch session', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('aborts the in-flight list and opens no watch when stopped', async () => {
    const listDeferred = createDeferredJson<unknown>();
    mockedKy.get.mockImplementation(() => listDeferred.response);

    const { signal, abort, listeners } = createFakeSignal();
    const onResponse = jest.fn();
    const api = makeApi('/session-stop');
    const pending = api.listWatch({ onResponse, signal, retryFlag: true });

    expect(listeners.size).toBe(1);
    expect(mockedKy.get).toHaveBeenCalledTimes(1);
    const fetchOptions = mockedKy.get.mock.calls[0][1];
    expect(fetchOptions.signal.aborted).toBe(false);

    abort();

    // The caller's abort reaches the request of this session
    expect(fetchOptions.signal.aborted).toBe(true);

    listDeferred.resolve(nsList);
    const stop = await pending;
    expect(typeof stop).toBe('function');

    expect(onResponse).not.toHaveBeenCalled();
    // No discovery, so no watch was even considered
    expect(mockedKy.get).toHaveBeenCalledTimes(1);
  });

  it('delivers sdk changes until stop(), then mutes them', async () => {
    mockedKy.get.mockImplementation((url: string) => {
      if (url.endsWith('/namespaces')) {
        return jsonResponse(nsList);
      }
      return jsonResponse(discovery(['list']));
    });
    mockedKy.post.mockImplementation(() => jsonResponse(ns('created')));

    const onResponse = jest.fn();
    const api = makeApi('/session-mute');
    const stop = await api.listWatch({ onResponse });

    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(onResponse.mock.calls[0][0].items.length).toBe(1);

    const sdk = new KubeSdk({ basePath: '/session-mute' }, []);

    await sdk.createyYaml([ns('created')]);
    expect(onResponse).toHaveBeenCalledTimes(2);
    expect(onResponse.mock.calls[1][1]).toMatchObject({ type: 'ADDED' });

    stop();
    await sdk.createyYaml([ns('created-again')]);
    expect(onResponse).toHaveBeenCalledTimes(2);
  });

  it('rejects the first attempt and removes the abort listener', async () => {
    mockedKy.get.mockImplementation(() =>
      rejectedResponse(new Error('network down'))
    );

    const { signal } = createFakeSignal();
    const api = makeApi('/session-first-failure');

    await expect(api.listWatch({ signal })).rejects.toThrow('network down');
    expect(signal.removeEventListener).toHaveBeenCalledWith(
      'abort',
      expect.any(Function)
    );
  });

  it('opens no watch when the caller aborts during discovery', async () => {
    const discoveryDeferred = createDeferredJson<unknown>();
    mockedKy.get.mockImplementation((url: string) => {
      if (url.endsWith('/namespaces')) {
        return jsonResponse(nsList);
      }
      return discoveryDeferred.response;
    });

    const { signal, abort } = createFakeSignal();
    const onResponse = jest.fn();
    const api = makeApi('/session-abort-discovery');
    const pending = api.listWatch({ onResponse, signal });

    // list has answered, discovery is in flight
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockedKy.get).toHaveBeenCalledTimes(2);

    abort();
    discoveryDeferred.resolve(discovery(['watch']));

    await pending;
    expect(onResponse).not.toHaveBeenCalled();
    // list + discovery only; the aborted flag stopped the watch
    expect(mockedKy.get).toHaveBeenCalledTimes(2);
  });

  it('keeps retrying in the session when an attempt fails', async () => {
    // Retry N waits 2^N seconds (retryFunc), so the first retry is 1000ms away
    jest.useFakeTimers();
    mockedKy.get.mockImplementation((url: string) => {
      if (url.endsWith('/namespaces')) {
        return mockedKy.get.mock.calls.length === 1
          ? rejectedResponse(new Error('list failed'))
          : jsonResponse(nsList);
      }
      return jsonResponse(discovery(['list']));
    });

    const onResponse = jest.fn();
    const api = makeApi('/session-retry');
    await api.listWatch({ onResponse, retryFlag: true });

    expect(onResponse).not.toHaveBeenCalled();
    expect(mockedKy.get).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);

    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(onResponse.mock.calls[0][0].items.length).toBe(1);
  });

  it('stops a scheduled retry after stop()', async () => {
    jest.useFakeTimers();
    mockedKy.get.mockImplementation(() =>
      rejectedResponse(new Error('list failed'))
    );

    const api = makeApi('/session-retry-stop');
    const stop = await api.listWatch({ retryFlag: true });
    expect(mockedKy.get).toHaveBeenCalledTimes(1);

    stop();
    await jest.advanceTimersByTimeAsync(60_000);

    expect(mockedKy.get).toHaveBeenCalledTimes(1);
  });

  it('stops the watch when onResponse throws after the watch is up', async () => {
    mockedKy.get.mockImplementation((url: string) => {
      if (url.endsWith('/namespaces')) {
        return jsonResponse(nsList);
      }
      return jsonResponse(discovery(['list']));
    });
    mockedKy.post.mockImplementation(() => jsonResponse(ns('created')));

    const onResponse = jest.fn(() => {
      throw new Error('render boom');
    });
    const api = makeApi('/session-onresponse-throw');

    await expect(api.listWatch({ onResponse })).rejects.toThrow('render boom');

    // The sdk watch of the failed attempt must not deliver anything
    const sdk = new KubeSdk({ basePath: '/session-onresponse-throw' }, []);
    await sdk.createyYaml([ns('created')]);
    expect(onResponse).toHaveBeenCalledTimes(1);
  });

  it('aborts the server watch stream when stopped', async () => {
    const reader = { read: jest.fn(() => new Promise(() => undefined)) };
    let watchSignal: AbortSignal | undefined;
    mockedKy.get.mockImplementation(
      (
        url: string,
        options: { signal?: AbortSignal; searchParams?: unknown }
      ) => {
        if (options.searchParams) {
          watchSignal = options.signal;
          return Promise.resolve({ body: { getReader: () => reader } });
        }
        if (url.endsWith('/namespaces')) {
          return jsonResponse(nsList);
        }
        return jsonResponse(discovery(['watch']));
      }
    );

    const onResponse = jest.fn();
    const api = makeApi('/session-watch-stream');
    const stop = await api.listWatch({ onResponse });

    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(reader.read).toHaveBeenCalled();
    expect(watchSignal?.aborted).toBe(false);

    stop();
    expect(watchSignal?.aborted).toBe(true);
  });
});
