// IndexedDB 封装：项目对象走 objectStore，大体积二进制（网格/照片）走 blob store

const DB_NAME = "karst-light-studio";
const DB_VERSION = 1;
const STORE = {
  project: "project",
  cave: "cave",
  blob: "blob",
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE.project)) db.createObjectStore(STORE.project, { keyPath: "id" });
      if (!db.objectStoreNames.contains(STORE.cave)) db.createObjectStore(STORE.cave, { keyPath: "id" });
      if (!db.objectStoreNames.contains(STORE.blob)) db.createObjectStore(STORE.blob);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result as T);
        req.onerror = () => reject(req.error);
      })
  );
}

export const idb = {
  async put<T>(store: string, value: T, key?: IDBValidKey): Promise<IDBValidKey> {
    return tx(store, "readwrite", (s) => s.put(value as object, key));
  },
  async get<T>(store: string, key: IDBValidKey | undefined): Promise<T | undefined> {
    if (key === undefined || key === null) return undefined;
    return tx<T | undefined>(store, "readonly", (s) => s.get(key));
  },
  async getAll<T>(store: string): Promise<T[]> {
    return tx<T[]>(store, "readonly", (s) => s.getAll());
  },
  async delete(store: string, key: IDBValidKey): Promise<void> {
    await tx(store, "readwrite", (s) => s.delete(key));
  },
  async keys(store: string): Promise<IDBValidKey[]> {
    return tx<IDBValidKey[]>(store, "readonly", (s) => s.getAllKeys());
  },
};

export const STORES = STORE;

/** 结构化克隆无法直接处理 TypedArray 视图以外的东西；MeshData 全是 TypedArray，可直接存 */
export async function saveMesh(key: string, mesh: unknown): Promise<void> {
  await idb.put(STORE.blob, mesh, key);
}

export async function loadMesh<T>(key: string): Promise<T | undefined> {
  return idb.get<T>(STORE.blob, key);
}

export async function savePhoto(key: string, blob: Blob): Promise<void> {
  await idb.put(STORE.blob, blob, key);
}

export async function loadPhoto(key: string): Promise<Blob | undefined> {
  return idb.get<Blob>(STORE.blob, key);
}

export async function deleteBlob(key: string): Promise<void> {
  await idb.delete(STORE.blob, key);
}
