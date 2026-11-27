// Saving cases.
// On claude.ai the page can keep cases in the artifact's database, so they
// follow the analyst to any device. Everywhere else (for example GitHub Pages)
// cases are kept in this browser with IndexedDB. Uploaded documents themselves
// stay in this browser only.

const LOCAL_DB = 'etrust-v1';
let idb = null;
let remote = null;

function openIdb() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(LOCAL_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('cases');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

export async function initStore() {
  idb = await openIdb();
  try {
    if (window.claude && typeof window.claude.use === 'function') {
      remote = await Promise.race([window.claude.use('db'), new Promise(r => setTimeout(() => r(null), 8000))]);
    }
  } catch { remote = null; }
  return { remote: !!remote, local: !!idb };
}

function idbGet(key) {
  return new Promise((resolve) => {
    if (!idb) return resolve(null);
    try {
      const r = idb.transaction('cases').objectStore('cases').get(key);
      r.onsuccess = () => resolve(r.result || null); r.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
function idbPut(key, val) {
  return new Promise((resolve) => {
    if (!idb) return resolve(false);
    try {
      const tx = idb.transaction('cases', 'readwrite');
      tx.objectStore('cases').put(val, key);
      tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false);
    } catch { resolve(false); }
  });
}
function idbAll() {
  return new Promise((resolve) => {
    if (!idb) return resolve([]);
    try {
      const r = idb.transaction('cases').objectStore('cases').getAll();
      r.onsuccess = () => resolve(r.result || []); r.onerror = () => resolve([]);
    } catch { resolve([]); }
  });
}
function idbDel(key) {
  return new Promise((resolve) => {
    if (!idb) return resolve(false);
    try {
      const tx = idb.transaction('cases', 'readwrite');
      tx.objectStore('cases').delete(key);
      tx.oncomplete = () => resolve(true); tx.onerror = () => resolve(false);
    } catch { resolve(false); }
  });
}

// What gets saved: everything except page images and page text of example
// documents, which ship with the app and are loaded from files.
function slim(c) {
  const { docs, ...rest } = c;
  return { ...rest, docs: c.example ? null : docs };
}

export async function saveCase(c) {
  const data = slim(c);
  c.savedAt = data.savedAt = new Date().toISOString();
  await idbPut(c.id, data);
  if (remote) {
    try {
      const { docs, ...shared } = data; // documents never go to the shared database
      await remote.doc(`cases/${c.id}`).set(JSON.parse(JSON.stringify(shared)));
      c.syncedAt = new Date().toISOString();
    } catch (e) { c.syncError = String(e && (e.message || e.code) || e); }
  }
}

export async function loadSaved(id) {
  let local = await idbGet(id);
  let shared = null;
  if (remote) {
    try { const snap = await remote.doc(`cases/${id}`).get(); shared = snap && (typeof snap.data === 'function' ? snap.data() : snap); } catch {}
  }
  if (shared && local) return (shared.savedAt || '') > (local.savedAt || '') ? { ...shared, docs: local.docs } : local;
  return local || shared || null;
}

export async function listSaved() {
  const out = new Map();
  for (const c of await idbAll()) out.set(c.id, c);
  if (remote) {
    try {
      const snap = await remote.collection('cases').get();
      const docs = snap && (snap.docs || snap);
      for (const d of docs || []) {
        const v = typeof d.data === 'function' ? d.data() : d;
        if (v && v.id && (!out.has(v.id) || (v.savedAt || '') > (out.get(v.id).savedAt || ''))) out.set(v.id, { ...v, docs: out.get(v.id)?.docs || null });
      }
    } catch {}
  }
  return [...out.values()];
}

export async function deleteSaved(id) {
  await idbDel(id);
  if (remote) { try { await remote.doc(`cases/${id}`).delete(); } catch {} }
}
