// Step 8 · AUDIT LOG
// Every action (a document read, an AI answer, a blocked quote, an analyst's
// decision, a sign-off) is written to an append-only log. Each entry stores the
// SHA-256 hash of the entry before it, so changing any past entry breaks every
// hash after it, and "Verify integrity" finds the exact entry that was altered.
// The same idea as a blockchain, without the blockchain. No AI is used here.

async function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const GENESIS = '0'.repeat(64);

function body(e) {
  // the fields that the hash protects, in a fixed order
  return JSON.stringify([e.seq, e.at, e.actor, e.action, e.target ?? null, e.detail ?? null, e.prev]);
}

// Writes are queued so that entries made at the same moment still chain in order.
const queues = new WeakMap();

export function append(log, { actor, action, target, detail }) {
  const run = async () => {
    const prev = log.length ? log[log.length - 1].hash : GENESIS;
    const entry = { seq: log.length + 1, at: new Date().toISOString(), actor, action, target: target ?? null, detail: detail ?? null, prev };
    entry.hash = await sha256(body(entry));
    log.push(entry);
    return entry;
  };
  const next = (queues.get(log) || Promise.resolve()).then(run, run);
  queues.set(log, next);
  return next;
}

// Returns { ok, checked, brokenAt } — brokenAt is the first entry whose hash no longer matches.
export async function verifyChain(log) {
  let prev = GENESIS;
  for (const e of log) {
    if (e.prev !== prev) return { ok: false, checked: e.seq - 1, brokenAt: e.seq, reason: 'Link to the previous entry does not match' };
    const h = await sha256(body(e));
    if (h !== e.hash) return { ok: false, checked: e.seq - 1, brokenAt: e.seq, reason: 'Entry was changed after it was written' };
    prev = e.hash;
  }
  return { ok: true, checked: log.length, brokenAt: null };
}
