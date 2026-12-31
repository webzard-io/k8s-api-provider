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

function discovery(verbs: string[]) {
  return {
    resources: [
      { name: 'namespaces', kind: 'Namespace', namespaced: false, verbs },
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

/** Let queued microtasks run */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('GlobalStore with SDK events during watch setup', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it.each(['fail', 'succeed', 'destroy'])(
    'holds SDK updates until discovery completes (%s)',
    async outcome => {
      const basePath = '/early-sdk-' + outcome;
      const pending = createDeferredJson<unknown>();
      let lists = 0;
      let discoverySignal: AbortSignal | undefined;
      mockedKy.get.mockImplementation(
        (url: string, options: { signal: AbortSignal }) => {
          if (url.endsWith('/namespaces')) {
            lists++;
            return jsonResponse(nsList);
          }
          if (!discoverySignal) {
            discoverySignal = options.signal;
            return pending.response;
          }
          return jsonResponse(discovery(['list', 'patch']));
        }
      );
      const update = {
        ...ns('initial'),
        metadata: { name: 'initial', resourceVersion: '2' },
      };
      mockedKy.patch.mockReturnValue(jsonResponse(update));
      const store = new GlobalStore({ apiUrl: basePath }, []);
      const listener = jest.fn();
      store.subscribe('namespaces', listener);
      try {
        const first = store.get('namespaces');
        await flush();
        expect(discoverySignal).toBeDefined();
        await new KubeSdk({ basePath }, []).applyYaml([update]);
        await flush();
        expect(listener).not.toHaveBeenCalled();
        if (outcome === 'destroy') {
          store.destroy();
          await expect(first).rejects.toBe('GlobalStore has been destroyed');
          expect(discoverySignal?.aborted).toBe(true);
          pending.resolve(discovery(['list']));
        } else if (outcome === 'fail') {
          pending.reject(new Error('discovery failed'));
          await expect(first).rejects.toThrow('discovery failed');
          await store.get('namespaces');
          expect(lists).toBe(2);
        } else {
          pending.resolve(discovery(['list']));
          await expect(first).resolves.toMatchObject({ items: [update] });
          await flush();
          expect(listener).toHaveBeenCalledTimes(1);
          await expect(store.get('namespaces')).resolves.toMatchObject({
            items: [update],
          });
        }
      } finally {
        store.destroy();
      }
    }
  );
});
