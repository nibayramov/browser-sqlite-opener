export interface SqliteStorageAdapter {
  /** Load raw SQLite binary bytes, or return null if no database exists yet. */
  load(): Promise<Uint8Array | null>;
  /** Persist raw SQLite binary bytes to the underlying storage. */
  save(bytes: Uint8Array): Promise<void>;
  /** Check whether a persisted database currently exists. */
  exists?(): Promise<boolean>;
  /** Remove the persisted database from storage if it exists. */
  remove?(): Promise<void>;
}

export interface OpenPersistentOptions {
  /** Create a new empty database when storage does not exist yet. Default: true. */
  create?: boolean;
  /** Open in read-only mode (rejects save/flush operations). Default: false. */
  readonly?: boolean;
  /** Automatically schedule a save after mutating exec/run calls. Default: false. */
  autoSave?: boolean;
  /** Debounce delay in ms for scheduleSave() / autoSave. Default: 0. */
  autoSaveDebounceMs?: number;
}
