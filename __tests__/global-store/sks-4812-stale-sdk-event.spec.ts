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
import { GlobalStore } from '../../src/global-store';
import { KubeSdk, Unstructured, UnstructuredList } from '../../src/kube-api';

const mockedKy = ky as unknown as {
  get: jest.Mock;
  patch: jest.Mock;
};

const RESOURCE = 'namespaces';
const BASE_PATH = '/sks-4812';

const pendingItem = {
  apiVersion: 'v1',
  kind: 'Namespace',
  metadata: { name: 'target', resourceVersion: '2' },
  status: { phase: 'Pending' },
} as unknown as Unstructured;

const boundItem = {
  apiVersion: 'v1',
  kind: 'Namespace',
  metadata: { name: 'target', resourceVersion: '3' },
  status: { phase: 'Bound' },
} as unknown as Unstructured;

const initialList: UnstructuredList = {
  apiVersion: 'v1',
  kind: 'NamespaceList',
  metadata: {},
  items: [pendingItem],
};

const discovery = {
  resources: [
    {
      name: RESOURCE,
      kind: 'Namespace',
      namespaced: false,
      verbs: ['list', 'patch', 'watch'],
    },
  ],
};

function jsonResponse(data: unknown) {
  return { json: () => Promise.resolve(data) };
}

/**
 * Response body of the server watch: `read()` waits until the test pushes a
 * line, the way the server pushes watch events.
 */
function createWatchStream() {
  const queued: string[] = [];
  let waiting:
    | ((chunk: { done: boolean; value: Uint8Array }) => void)
    | undefined;

  const push = (event: unknown) => {
    const value = new TextEncoder().encode(`${JSON.stringify(event)}\n`);
    if (waiting) {
      const resolve = waiting;
      waiting = undefined;
      resolve({ done: false, value });
    } else {
      queued.push(JSON.stringify(event));
    }
  };

  const reader = {
    read: jest.fn(
      () =>
        new Promise<{ done: boolean; value: Uint8Array }>(resolve => {
          const next = queued.shift();
          if (next) {
            resolve({
              done: false,
              value: new TextEncoder().encode(`${next}\n`),
            });
          } else {
            waiting = resolve;
          }
        })
    ),
  };

  return { body: { getReader: () => reader }, push };
}

/** Let queued microtasks and the stream reader run */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

async function currentItem(store: GlobalStore) {
  const list = await store.get<UnstructuredList>(RESOURCE);
  return list.items[0] as unknown as { status: { phase: string } };
}

describe('SKS-4812', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  /**
   * The server watch delivers a newer state (resourceVersion 3, Bound), then a
   * completed SDK request (`applyYaml` via the shared mitt event) delivers the
   * response of its own older request (resourceVersion 2, Pending). The SDK
   * event path does not compare versions, so it overwrites the newer state and
   * the page keeps showing the stale one until a full refresh.
   *
   * `failing` marks the test as a known defect: it passes while the store
   * prefers the SDK event, and starts failing once the fix lands (ignore SDK
   * events while the server watch is active, or compare resourceVersion), so
   * the wrapper has to be removed then.
   */
  it.failing(
    'keeps the newer state from the server watch over a stale SDK event',
    async () => {
      const watchStream = createWatchStream();
      mockedKy.get.mockImplementation(
        (url: string, options: { searchParams?: unknown }) => {
          if (options?.searchParams) {
            return Promise.resolve({ body: watchStream.body });
          }
          if (url.endsWith(`/${RESOURCE}`)) {
            return jsonResponse(initialList);
          }
          return jsonResponse(discovery);
        }
      );
      // The patch answers with the state the request saw before the server moved on
      mockedKy.patch.mockImplementation(() => jsonResponse(pendingItem));

      const store = new GlobalStore({ apiUrl: BASE_PATH }, []);
      const pending = store.get(RESOURCE);
      await flush();
      await pending;
      expect((await currentItem(store)).status.phase).toBe('Pending');

      // The server watch moves the item to Bound
      watchStream.push({ type: 'MODIFIED', object: boundItem });
      await flush();
      expect((await currentItem(store)).status.phase).toBe('Bound');

      // A finished SDK request emits its older response through the sdk watch
      const sdk = new KubeSdk({ basePath: BASE_PATH }, []);
      await sdk.applyYaml([pendingItem]);
      await flush();

      expect((await currentItem(store)).status.phase).toBe('Bound');
    }
  );
});
