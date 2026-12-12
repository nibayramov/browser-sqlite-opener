import { useRef, useSyncExternalStore } from 'react';

export type StoreListener = () => void;

export interface Store<T> {
  getState: () => T;
  setState: (updater: Partial<T> | ((prev: T) => Partial<T>)) => void;
  subscribe: (listener: StoreListener) => () => void;
}

export function createStore<T extends object>(initialState: T): Store<T> {
  let state = initialState;
  const listeners = new Set<StoreListener>();

  return {
    getState: () => state,
    setState: (updater) => {
      const patch = typeof updater === 'function' ? updater(state) : updater;
      if (!patch) return;

      let changed = false;
      for (const key in patch) {
        if (
          Object.prototype.hasOwnProperty.call(patch, key) &&
          !Object.is(state[key], patch[key])
        ) {
          changed = true;
          break;
        }
      }
      if (!changed) return;

      state = { ...state, ...patch };
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useStore<T extends object, U>(
  store: Store<T>,
  selector: (state: T) => U
): U {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState())
  );
}

function shallowEqual<U>(a: U, b: U): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i] as keyof U;
    if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

export function useStoreShallow<T extends object, U>(
  store: Store<T>,
  selector: (state: T) => U
): U {
  const prevRef = useRef<{ hasValue: boolean; value: U }>({
    hasValue: false,
    value: undefined as U,
  });

  const getSnapshot = () => {
    const next = selector(store.getState());
    if (prevRef.current.hasValue && shallowEqual(prevRef.current.value, next)) {
      return prevRef.current.value;
    }
    prevRef.current = { hasValue: true, value: next };
    return next;
  };

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
