// Хранилище книг в IndexedDB (всё остаётся на устройстве)
const DB_NAME = 'moi-knigi';
const VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('content')) db.createObjectStore('content');
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    const r = fn(s);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Не хватает места на устройстве'));
  }));
}

export const db = {
  allBooks: () => tx('books', 'readonly', (s) => s.getAll()),
  getBook: (id) => tx('books', 'readonly', (s) => s.get(id)),
  putBook: (b) => tx('books', 'readwrite', (s) => s.put(b)),
  getContent: (id) => tx('content', 'readonly', (s) => s.get(id)),
  putContent: (id, c) => tx('content', 'readwrite', (s) => s.put(c, id)),
  getFile: (id) => tx('files', 'readonly', (s) => s.get(id)),
  putFile: (id, f) => tx('files', 'readwrite', (s) => s.put(f, id)),
  async deleteBook(id) {
    await tx('books', 'readwrite', (s) => s.delete(id));
    await tx('content', 'readwrite', (s) => s.delete(id));
    await tx('files', 'readwrite', (s) => s.delete(id));
  },
};

// Просим браузер не удалять данные при нехватке места
export async function requestPersist() {
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch {}
}
