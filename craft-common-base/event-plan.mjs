import { check, count, rows, token } from './advice.mjs';

// Permissions, secret handling and verification gates never enter the auction.
const subscriptions = {
  prompt: ['recall', 'impact'],
  edit: ['recall', 'impact'],
  failure: ['impact', 'compression'],
  compact: ['compression'],
  branch: [],
  delivery: ['recall', 'impact', 'compression', 'usage'],
};
const roles = new Set(subscriptions.delivery);

export function eventPlan({ event, offers, signals = {}, limited, blocked, approved }) {
  check(typeof event === 'string' && Object.hasOwn(subscriptions, event));
  const slots = subscriptions[event];
  const ids = new Set();
  const candidates = [];
  for (const offer of rows(offers)) {
    const { role, id, cost, quality } = offer;
    check(roles.has(role) && !ids.has(token(id)));
    ids.add(id);
    count(cost);
    check(count(quality) <= 3);
    if (!slots.includes(role) || ['external', 'disabled', 'unavailable'].includes(signals[role]?.source)) continue;
    candidates.push(offer);
  }
  const conserve = limited === true && event !== 'failure';
  candidates.sort((a, b) => {
    const quality = b.quality - a.quality;
    const cost = a.cost - b.cost;
    return (conserve ? cost || quality : quality || cost) || a.id.localeCompare(b.id, 'en');
  });
  const selected = [];
  if (approved === true && !blocked) {
    for (const role of slots) {
      const match = candidates.find((offer) => offer.role === role);
      if (match) selected.push(match.id);
    }
  }
  return { event, selected, conserve };
}

// Only caller-owned functions can run. Never load modules from event data.
export function eventScope(input) {
  const plan = eventPlan(input);
  const enabled = new Set(plan.selected);
  const cache = new Map();
  return {
    plan,
    read(id, produce) {
      if (!enabled.has(id)) return undefined;
      if (!cache.has(id)) cache.set(id, produce());
      return cache.get(id);
    },
  };
}
