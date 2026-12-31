// Offline-first IndexedDB storage + mutation outbox for Pulso PWA v2
const DB_NAME = "pulso_offline_v1";
const DB_VERSION = 2;

const STORES = [
  "habits",
  "habit_logs",
  "daily_checkins",
  "goals",
  "gym_sessions",
  "finance_snapshots",
  "weekly_plans",
  "therapy_sessions",
  "outbox",
  "meta"
];

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          if (name === "outbox") {
            db.createObjectStore(name, { keyPath: "opId" });
          } else if (name === "meta") {
            db.createObjectStore(name, { keyPath: "key" });
          } else {
            db.createObjectStore(name, { keyPath: "id" });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function putOne(storeName, item) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).put(item);
  await txDone(tx);
}

export async function deleteOne(storeName, key) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

export async function replaceStore(storeName, items) {
  const db = await openDB();
  const tx = db.transaction(storeName, "readwrite");
  const store = tx.objectStore(storeName);
  store.clear();
  for (const item of items) {
    store.put(item);
  }
  await txDone(tx);
}

export async function clearAllLocalData() {
  const db = await openDB();
  const tx = db.transaction(STORES, "readwrite");
  for (const name of STORES) {
    tx.objectStore(name).clear();
  }
  await txDone(tx);
}

export async function getMeta(key, fallback = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("meta", "readonly");
    const req = tx.objectStore("meta").get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : fallback);
    req.onerror = () => reject(req.error);
  });
}

export async function setMeta(key, value) {
  await putOne("meta", { key, value });
}

export async function queueMutation(op) {
  const opId = op.opId || `${op.table}:${op.dedupeKey || crypto.randomUUID()}`;
  const entry = {
    opId,
    table: op.table,
    action: op.action,
    payload: op.payload,
    onConflict: op.onConflict || null,
    createdAt: new Date().toISOString()
  };
  await putOne("outbox", entry);
  return entry;
}

export async function getOutbox() {
  const items = await getAll("outbox");
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function removeOutboxItem(opId) {
  await deleteOne("outbox", opId);
}
