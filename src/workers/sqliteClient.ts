import type {
  WorkerAction,
  WorkerEvent,
  WorkerResponse,
  WorkerResultMap,
} from './protocol';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

type WorkerEventListener = (event: WorkerEvent) => void;

class SqliteWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private eventListeners = new Set<WorkerEventListener>();

  onEvent(listener: WorkerEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(new URL('./sqlite.worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if ('kind' in msg) {
        for (const listener of this.eventListeners) {
          listener(msg);
        }
        return;
      }

      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);

      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error));
      }
    };

    worker.onerror = (event) => {
      const error = new Error(event.message || 'SQLite worker crashed.');
      for (const [, entry] of this.pending) {
        entry.reject(error);
      }
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
    };

    this.worker = worker;
    return worker;
  }

  request<T extends WorkerAction>(
    action: T,
    transfer?: Transferable[],
  ): Promise<WorkerResultMap[T['type']]> {
    const worker = this.ensureWorker();
    const id = this.nextId++;

    return new Promise<WorkerResultMap[T['type']]>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ ...action, id }, transfer ?? []);
    });
  }

  dispose(): void {
    for (const [, entry] of this.pending) {
      entry.reject(new Error('SQLite worker disposed.'));
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }
}

export const sqliteClient = new SqliteWorkerClient();
