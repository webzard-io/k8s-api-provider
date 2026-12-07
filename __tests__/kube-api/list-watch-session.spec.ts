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
  const listeners = new Map<() => void, AddEventListenerOptions | undefined>();
  const signal = {
    aborted: false,
    addEventListener: jest.fn(
      (
        _type: string,
        listener: () => void,
        options?: AddEventListenerOptions
      ) => {
        listeners.set(listener, options);
      }
    ),
    removeEventListener: jest.fn((_type: string, listener: () => void) => {
      listeners.delete(listener);
    }),
  };
  const abort = () => {
    signal.aborted = true;
    for (const [listener, options] of [...listeners]) {
      if (options?.once) {
        listeners.delete(listener);
      }
      listener();
    }
  };
  return { signal: signal as unknown as AbortSignal, abort, listeners };
}

type SocketEvent = { code?: number; reason?: string; data?: string };
type Listener = (event: SocketEvent) => void;

/**
 * The parts of a browser WebSocket that `watchByWebsocket` uses. `close()`
 * fires the close event synchronously.
 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  private listeners = new Map<string, Listener[]>();

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }

  close = jest.fn((code?: number, reason?: string) => {
    if (this.readyState === this.CLOSED) {
      return;
    }
    this.readyState = this.CLOSED;
    this.emit('close', { code, reason });
  });

  open() {
    this.readyState = this.OPEN;
    this.emit('open', {});
  }

  /** The server sends a watch event */
  receive(event: unknown) {
    this.emit('message', { data: JSON.stringify(event) });
  }

  /** The connection drops without a manual close */
  drop() {
    this.readyState = this.CLOSED;
    this.emit('close', { code: 1006, reason: '' });
  }

  private emit(type: string, event: SocketEvent) {
    for (const listener of this.listeners.get(type) || []) {
      listener(event);
    }
  }
}

function makeApi(basePath: string, watchWsBasePath?: string) {
  return new KubeApi<UnstructuredList>({
    basePath,
    watchWsBasePath,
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
    // A new object: an ADDED of a known one is never reported for sdk events
    mockedKy.post.mockImplementation(() => jsonResponse(ns('created-again')));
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

  it('ends quietly when called with an already-aborted signal', async () => {
    const { signal, abort, listeners } = createFakeSignal();
    abort();
    const onResponse = jest.fn();
    const api = makeApi('/session-pre-aborted');

    const stop = await api.listWatch({ onResponse, signal });
    expect(typeof stop).toBe('function');
    expect(listeners.size).toBe(0);
    expect(mockedKy.get).not.toHaveBeenCalled();
    expect(onResponse).not.toHaveBeenCalled();
  });

  it('ends quietly when the in-flight list rejects after the caller aborts', async () => {
    const listDeferred = createDeferredJson<unknown>();
    mockedKy.get.mockImplementation(() => listDeferred.response);

    const { signal, abort } = createFakeSignal();
    const onResponse = jest.fn();
    const api = makeApi('/session-abort-list-reject');
    const pending = api.listWatch({ onResponse, signal });

    abort();
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    listDeferred.reject(abortError);

    const stop = await pending;
    expect(typeof stop).toBe('function');
    expect(onResponse).not.toHaveBeenCalled();
    expect(mockedKy.get).toHaveBeenCalledTimes(1);
  });

  it('ends quietly when discovery rejects with the request abort reason', async () => {
    const controller = new AbortController();
    const pendingDiscovery = createDeferredJson<unknown>();
    mockedKy.get
      .mockReturnValueOnce(jsonResponse(nsList))
      .mockReturnValueOnce(pendingDiscovery.response);
    const onResponse = jest.fn();
    const pending = makeApi('/session-abort-discovery-reject').listWatch({
      signal: controller.signal,
      onResponse,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const discoverySignal: AbortSignal = mockedKy.get.mock.calls[1][1].signal;
    controller.abort();
    expect(discoverySignal.aborted).toBe(true);
    pendingDiscovery.reject(discoverySignal.reason);

    await expect(pending).resolves.toEqual(expect.any(Function));
    expect(onResponse).not.toHaveBeenCalled();
    expect(mockedKy.get).toHaveBeenCalledTimes(2);
  });

  it('keeps retrying in the session when an attempt fails', async () => {
    // Retry N waits 2^N seconds, so the first retry is 1000ms away.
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
    const stop = await api.listWatch({ onResponse, retryFlag: true });

    expect(onResponse).not.toHaveBeenCalled();
    expect(mockedKy.get).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);

    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(onResponse.mock.calls[0][0].items.length).toBe(1);
    stop();
  });

  it('retries recovering sessions right away with a fresh backoff on resetRetryState()', async () => {
    jest.useFakeTimers();
    mockedKy.get.mockImplementation(() =>
      rejectedResponse(new Error('offline'))
    );
    const api = makeApi('/reset-retries');
    const stopA = await api.listWatch({ namespace: 'a', retryFlag: true });
    const stopB = await api.listWatch({ namespace: 'b', retryFlag: true });

    // The retries 1s and 2s later fail too, so the next one is 4s away
    await jest.advanceTimersByTimeAsync(1000 + 2000);
    expect(mockedKy.get).toHaveBeenCalledTimes(6);

    api.resetRetryState();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockedKy.get).toHaveBeenCalledTimes(8);

    // Backing off from 1s again
    await jest.advanceTimersByTimeAsync(1000);
    expect(mockedKy.get).toHaveBeenCalledTimes(10);

    stopA();
    stopB();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockedKy.get).toHaveBeenCalledTimes(10);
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

  it.each(['Error', 'AbortError'])(
    'preserves an onResponse %s when the callback also aborts',
    async name => {
      mockedKy.get.mockImplementation((url: string) =>
        jsonResponse(url.endsWith('/namespaces') ? nsList : discovery(['list']))
      );
      const controller = new AbortController();
      const failure = new Error('render failed');
      failure.name = name;
      const api = makeApi(`/session-abort-callback-${name}`);

      await expect(
        api.listWatch({
          signal: controller.signal,
          onResponse: () => {
            try {
              throw failure;
            } finally {
              controller.abort();
            }
          },
        })
      ).rejects.toBe(failure);
    }
  );

  it('ends quietly when the caller aborts a pending HTTP read', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    const read = jest.fn(
      (signal: AbortSignal) =>
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );
    mockedKy.get.mockImplementation(
      (
        url: string,
        options: { signal: AbortSignal; searchParams?: unknown }
      ) => {
        if (options.searchParams) {
          return Promise.resolve({
            body: { getReader: () => ({ read: () => read(options.signal) }) },
          });
        }
        return jsonResponse(
          url.endsWith('/namespaces') ? nsList : discovery(['watch'])
        );
      }
    );
    await makeApi('/read-abort').listWatch({ signal: controller.signal });
    expect(read).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(read.mock.calls[0][0].aborted).toBe(true);
    // Lets the read reject. If nobody handled that, the test would fail by
    // itself: jest-circus listens for unhandled rejections while it runs
    await jest.advanceTimersByTimeAsync(0);
    // No retry is scheduled, not even one that would find the session stopped
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    // list + discovery + watch, no relist
    expect(mockedKy.get).toHaveBeenCalledTimes(3);
  });

  it.each(['read failure', 'connection failure'])(
    'reconnects an HTTP watch after %s until stopped',
    async outcome => {
      jest.useFakeTimers();
      const read = jest.fn(async () => {
        throw new Error('disconnected');
      });
      mockedKy.get.mockImplementation(
        (url: string, options: { searchParams?: unknown }) => {
          if (options.searchParams) {
            if (outcome === 'connection failure')
              return Promise.reject(new Error('connection refused'));
            return Promise.resolve({ body: { getReader: () => ({ read }) } });
          }
          return jsonResponse(
            url.endsWith('/namespaces') ? nsList : discovery(['watch'])
          );
        }
      );
      const onResponse = jest.fn();
      const stop = await makeApi('/http-' + outcome).listWatch({ onResponse });
      await jest.advanceTimersByTimeAsync(999);
      expect(onResponse).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(onResponse).toHaveBeenCalledTimes(2);
      stop();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(onResponse).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps backing off while onResponse throws for a resource without a server watch', async () => {
    jest.useFakeTimers();
    mockedKy.get.mockImplementation((url: string) =>
      jsonResponse(url.endsWith('/namespaces') ? nsList : discovery(['list']))
    );
    const onResponse = jest.fn(() => {
      throw new Error('render boom');
    });
    const stop = await makeApi('/no-watch-backoff').listWatch({
      onResponse,
      retryFlag: true,
    });
    expect(onResponse).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(onResponse).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1999);
    expect(onResponse).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(onResponse).toHaveBeenCalledTimes(3);
    stop();
  });

  describe('HTTP watch backoff', () => {
    const encoder = new TextEncoder();
    const ping = () => ({
      done: false,
      value: encoder.encode('{"type":"PING","object":{}}\n'),
    });

    /** Every watch connection reads from the next reader of `readers` */
    function mockHttpWatch(
      readers: Array<() => Promise<{ done: boolean; value?: Uint8Array }>>
    ) {
      let connections = 0;
      mockedKy.get.mockImplementation(
        (url: string, options: { searchParams?: unknown }) => {
          if (options.searchParams) {
            const read = readers[Math.min(connections++, readers.length - 1)];
            return Promise.resolve({ body: { getReader: () => ({ read }) } });
          }
          return jsonResponse(
            url.endsWith('/namespaces') ? nsList : discovery(['watch'])
          );
        }
      );
    }

    beforeEach(() => {
      jest.useFakeTimers();
    });

    it('keeps backing off while the watch closes without data', async () => {
      mockHttpWatch([async () => ({ done: true })]);
      const onResponse = jest.fn();
      const stop = await makeApi('/http-backoff-eof').listWatch({
        onResponse,
      });

      // Relists come 1s, 2s and 4s apart instead of every second
      await jest.advanceTimersByTimeAsync(1000);
      expect(onResponse).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1999);
      expect(onResponse).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(onResponse).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(3999);
      expect(onResponse).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1);
      expect(onResponse).toHaveBeenCalledTimes(4);
      stop();
    });

    it.each([
      ['html', '<html>login</html>'],
      ['malformed', 'not json\n'],
      ['error', '{"type":"ERROR","object":{"kind":"Status","code":410}}\n'],
      ['incomplete', '{"type":"MODIFIED"}\n'],
    ])('keeps backing off after an invalid %s response', async (kind, text) => {
      let reads = 0;
      mockHttpWatch([
        async () =>
          reads++ % 2 === 0
            ? { done: false, value: encoder.encode(text) }
            : { done: true },
      ]);
      const onResponse = jest.fn();
      const onEvent = jest.fn();
      const stop = await makeApi(`/http-invalid-${kind}`).listWatch({
        onResponse,
        onEvent,
      });
      try {
        await jest.advanceTimersByTimeAsync(2999);
        expect(onEvent).not.toHaveBeenCalled();
        expect(onResponse).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        expect(onResponse).toHaveBeenCalledTimes(3);
        await jest.advanceTimersByTimeAsync(3999);
        expect(onResponse).toHaveBeenCalledTimes(3);
      } finally {
        stop();
      }
    });

    it('resets backoff after a valid event split across chunks', async () => {
      const event = { type: 'ADDED', object: ns('created') };
      const message = JSON.stringify(event);
      const chunks = [
        'bad json\n' + message.slice(0, 8),
        message.slice(8) + '\n',
      ];
      mockHttpWatch([
        async () => ({ done: true }),
        async () =>
          chunks.length
            ? { done: false, value: encoder.encode(chunks.shift()) }
            : { done: true },
        () => new Promise(() => undefined),
      ]);
      const onResponse = jest.fn();
      const onEvent = jest.fn();
      const stop = await makeApi('/http-valid-split').listWatch({
        onResponse,
        onEvent,
      });
      try {
        await jest.advanceTimersByTimeAsync(2000);
        expect(onEvent.mock.calls).toEqual([[event]]);
        expect(onResponse).toHaveBeenCalledTimes(4);
      } finally {
        stop();
      }
    });

    it('starts the backoff over once the watch delivers data', async () => {
      let reads = 0;
      // Each connection delivers a PING, then ends
      mockHttpWatch([
        async () => (reads++ % 2 === 0 ? ping() : { done: true }),
      ]);
      const onResponse = jest.fn();
      const stop = await makeApi('/http-backoff-data').listWatch({
        onResponse,
      });

      await jest.advanceTimersByTimeAsync(1000);
      expect(onResponse).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1000);
      expect(onResponse).toHaveBeenCalledTimes(3);
      stop();
    });

    it('starts the backoff over once the watch stays up long enough', async () => {
      mockHttpWatch([
        // Closes right away: the next retry is 1s away, then 2s
        async () => ({ done: true }),
        // Stays up for 10s without data, then ends
        () =>
          new Promise(resolve =>
            setTimeout(() => resolve({ done: true }), 10_000)
          ),
        () => new Promise(() => undefined),
      ]);
      const onResponse = jest.fn();
      const stop = await makeApi('/http-backoff-stable').listWatch({
        onResponse,
      });

      await jest.advanceTimersByTimeAsync(1000);
      expect(onResponse).toHaveBeenCalledTimes(2);
      // Ends at 11s; without the reset the retry would wait 2s
      await jest.advanceTimersByTimeAsync(10_999);
      expect(onResponse).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(onResponse).toHaveBeenCalledTimes(3);
      stop();
    });
  });

  it('logs the rejection of an async onResponse', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    mockedKy.get.mockImplementation((url: string) => {
      if (url.endsWith('/namespaces')) {
        return jsonResponse(nsList);
      }
      return jsonResponse(discovery(['list']));
    });

    const error = new Error('async boom');
    const onResponse = jest.fn(async () => {
      throw error;
    });
    const api = makeApi('/session-async-onresponse');
    const stop = await api.listWatch({ onResponse });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onResponse).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(error);
    stop();
    consoleError.mockRestore();
  });

  describe('over a websocket', () => {
    const globals = globalThis as unknown as Record<string, unknown>;

    beforeEach(() => {
      jest.useFakeTimers();
      FakeWebSocket.instances = [];
      globals.WebSocket = FakeWebSocket;
      globals.location = { protocol: 'http:', host: 'localhost' };
    });

    afterEach(() => {
      delete globals.WebSocket;
      delete globals.location;
    });

    function mockListAndDiscovery(list: () => unknown) {
      mockedKy.get.mockImplementation((url: string) => {
        if (url.endsWith('/namespaces')) {
          return list();
        }
        return jsonResponse(discovery(['watch']));
      });
    }

    it('stopping one namespace does not cancel another namespace reconnecting', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      const api = makeApi('/multiple', 'ws://watch/multiple');
      const stopA = await api.listWatch({ namespace: 'a' });
      const onResponse = jest.fn();
      const stopB = await api.listWatch({ namespace: 'b', onResponse });
      FakeWebSocket.instances.forEach(socket => socket.open());
      FakeWebSocket.instances[1].drop();
      stopA();
      await jest.advanceTimersByTimeAsync(1000);
      stopB();
      expect(onResponse).toHaveBeenCalledTimes(2);
      expect(FakeWebSocket.instances).toHaveLength(3);
    });

    it('keeps backing off while the socket closes right after it opens', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      const api = makeApi('/ws-backoff-flap', 'ws://watch/ws-backoff-flap');
      const stop = await api.listWatch({});
      const sockets = FakeWebSocket.instances;

      sockets[0].open();
      sockets[0].drop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);

      sockets[1].open();
      sockets[1].drop();
      await jest.advanceTimersByTimeAsync(1999);
      expect(sockets).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(3);
      stop();
    });

    it('starts the backoff over once the socket delivers a message', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      const api = makeApi('/ws-backoff-data', 'ws://watch/ws-backoff-data');
      const stop = await api.listWatch({});
      const sockets = FakeWebSocket.instances;

      sockets[0].open();
      sockets[0].drop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(2);

      sockets[1].open();
      sockets[1].receive({ type: 'PING', object: {} });
      sockets[1].drop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(sockets).toHaveLength(3);
      stop();
    });

    it('does not treat a watch error as a healthy websocket message', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      const api = makeApi('/ws-backoff-error', 'ws://watch/ws-backoff-error');
      const onEvent = jest.fn();
      const stop = await api.listWatch({ onEvent });
      const sockets = FakeWebSocket.instances;
      try {
        sockets[0].open();
        sockets[0].drop();
        await jest.advanceTimersByTimeAsync(1000);
        sockets[1].open();
        sockets[1].receive({ type: 'ERROR', object: { code: 410 } });
        sockets[1].drop();
        await jest.advanceTimersByTimeAsync(1999);
        expect(sockets).toHaveLength(2);
        expect(onEvent).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(sockets).toHaveLength(3);
      } finally {
        stop();
      }
    });

    it('leaves a healthy session alone on resetRetryState()', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      const api = makeApi('/ws-reset-healthy', 'ws://watch/ws-reset-healthy');
      const stop = await api.listWatch({});
      const [socket] = FakeWebSocket.instances;
      socket.open();
      socket.receive({ type: 'PING', object: {} });

      api.resetRetryState();
      // Shorter than the 45s heartbeat timeout, which would close the socket
      await jest.advanceTimersByTimeAsync(30_000);

      expect(socket.close).not.toHaveBeenCalled();
      expect(FakeWebSocket.instances).toHaveLength(1);
      // list + discovery only
      expect(mockedKy.get).toHaveBeenCalledTimes(2);
      stop();
    });

    it('stops a relist that is in flight after the socket drops', async () => {
      const relist = createDeferredJson<unknown>();
      let lists = 0;
      mockListAndDiscovery(() =>
        ++lists === 1 ? jsonResponse(nsList) : relist.response
      );

      const onResponse = jest.fn();
      const api = makeApi('/session-ws-relist', 'ws://watch/session-ws-relist');
      const stop = await api.listWatch({ onResponse });
      expect(FakeWebSocket.instances).toHaveLength(1);
      FakeWebSocket.instances[0].open();
      expect(onResponse).toHaveBeenCalledTimes(1);

      // Retry 0 waits 1000ms, then relists in the session.
      FakeWebSocket.instances[0].drop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(lists).toBe(2);
      const relistSignal: AbortSignal =
        mockedKy.get.mock.calls.at(-1)[1].signal;
      expect(relistSignal.aborted).toBe(false);

      stop();
      expect(relistSignal.aborted).toBe(true);

      relist.resolve(nsList);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(onResponse).toHaveBeenCalledTimes(1);
    });

    it('retires the sdk listener of the previous watch when it reconnects', async () => {
      let lists = 0;
      mockListAndDiscovery(() =>
        jsonResponse(
          ++lists === 1 ? nsList : { ...nsList, items: [ns('relisted')] }
        )
      );
      mockedKy.post.mockImplementation(() => jsonResponse(ns('created')));

      const onResponse = jest.fn();
      const api = makeApi('/session-ws-sdk', 'ws://watch/session-ws-sdk');
      const stop = await api.listWatch({ onResponse });
      FakeWebSocket.instances[0].open();
      FakeWebSocket.instances[0].drop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(onResponse).toHaveBeenCalledTimes(2);

      const sdk = new KubeSdk({ basePath: '/session-ws-sdk' }, []);
      await sdk.createyYaml([ns('created')]);

      // Delivered once, on top of the new list. A leftover listener would also
      // deliver it on top of the list from before the reconnect
      expect(onResponse).toHaveBeenCalledTimes(3);
      expect(onResponse.mock.calls[2][0].items).toEqual([
        ns('relisted'),
        ns('created'),
      ]);
      stop();
    });

    it('closes an open socket and mutes sdk events when the caller aborts', async () => {
      mockListAndDiscovery(() => jsonResponse(nsList));
      mockedKy.post.mockImplementation(() => jsonResponse(ns('created')));

      const { signal, abort, listeners } = createFakeSignal();
      const onResponse = jest.fn();
      const api = makeApi('/session-ws-abort', 'ws://watch/session-ws-abort');
      await api.listWatch({ onResponse, signal });
      const [socket] = FakeWebSocket.instances;
      socket.open();
      expect(onResponse).toHaveBeenCalledTimes(1);

      abort();
      expect(socket.close).toHaveBeenCalledWith(3001, 'KUBEAPI_MANUAL_CLOSE');
      expect(listeners.size).toBe(0);

      const sdk = new KubeSdk({ basePath: '/session-ws-abort' }, []);
      await sdk.createyYaml([ns('created')]);
      await jest.advanceTimersByTimeAsync(60_000);

      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(1);
    });

    it.each(['during setup', 'after setup'])(
      'closes a socket that is still connecting once it opens when the caller aborts %s',
      async when => {
        mockListAndDiscovery(() => jsonResponse(nsList));
        const { signal, abort } = createFakeSignal();
        // The first onResponse runs right after the socket is created, before
        // the session holds the stop handler of the watch
        const onResponse = jest.fn(() => {
          if (when === 'during setup') abort();
        });
        const path = `ws-connecting-${when.replace(' ', '-')}`;
        const api = makeApi(`/${path}`, `ws://watch/${path}`);
        await api.listWatch({ onResponse, signal });
        if (when === 'after setup') abort();

        const [socket] = FakeWebSocket.instances;
        expect(socket.close).not.toHaveBeenCalled();
        socket.open();
        expect(socket.close).toHaveBeenCalledWith(3001, 'KUBEAPI_MANUAL_CLOSE');

        await jest.advanceTimersByTimeAsync(60_000);
        expect(FakeWebSocket.instances).toHaveLength(1);
        expect(onResponse).toHaveBeenCalledTimes(1);
      }
    );
  });
});
