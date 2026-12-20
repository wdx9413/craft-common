// Opaque references only. Evidence never carries executable instructions.
export function check(ok) {
  if (!ok) throw new Error('Invalid task evidence');
}

export function token(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/u.test(value));
  return value;
}

export function count(value) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}

export function rows(value) {
  check(Array.isArray(value) && value.length <= 256);
  return value;
}

export function decode(raw) {
  check(Buffer.byteLength(raw) <= 1048576);
  const data = JSON.parse(raw);
  token(data.task);
  token(data.revision);
  return data;
}

export function resolveClaims({ revision, claims = [] }) {
  const byId = new Map(rows(claims).map((row) => [token(row.id), row]));
  check(byId.size === claims.length);
  const rejected = new Set();
  const states = new Map();
  for (const row of claims) {
    check(['fact', 'hypothesis', 'decision', 'counterexample'].includes(row.kind));
    if (row.kind === 'decision') continue;
    if (row.kind === 'hypothesis') {
      states.set(row.id, 'open');
      continue;
    }
    const current = row.revision === revision && row.source !== undefined;
    if (current) token(row.source);
    states.set(row.id, current ? 'observed' : 'stale');
    if (row.kind === 'counterexample') {
      check(byId.has(row.ref) && byId.get(row.ref).kind !== 'counterexample');
      if (current) rejected.add(row.ref);
    }
  }
  for (const id of rejected) states.set(id, 'refuted');
  const visiting = new Set();
  function resolve(id) {
    if (states.has(id)) return states.get(id);
    check(byId.has(id) && !visiting.has(id));
    visiting.add(id);
    const needs = rows(byId.get(id).needs).map(resolve);
    visiting.delete(id);
    const valid = needs.length && needs.every((state) => ['observed', 'supported'].includes(state));
    states.set(id, valid ? 'supported' : 'reconsider');
    return states.get(id);
  }
  return claims.map(({ id, kind }) => ({ id, kind, state: resolve(id) }));
}
