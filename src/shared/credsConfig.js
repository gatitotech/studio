export const PASS_DURATION_SECONDS = 3600;
export const PASS_DURATION_MS = PASS_DURATION_SECONDS * 1000;

export const SIGNUP_BONUS_CREDS = 50;
export const MAX_CREDS_BALANCE = 5000;
export const COMPUTER_USE_PASS_COST = 1;
export const PASS_EXPIRY_WARNING_MS = 5 * 60 * 1000;

export const MODEL_PASS_COSTS = Object.freeze({
  'gatita-light': 0,
  'gatita-aura': 1,
  'gatita-valor': 2,
  'gatita-genesis': 5,
  'kimi-k3.1-pro': 8,
  'gatita-orion': 10,
});

export const TIER_CRED_GRANTS = Object.freeze({
  free: Object.freeze({
    id: 'free',
    monthly: 0,
    daily: 5,
    priceLabel: 'Free',
    priceCents: 0,
  }),
  plus: Object.freeze({
    id: 'plus',
    monthly: 400,
    daily: 15,
    priceLabel: '$1.99/mo',
    priceCents: 199,
  }),
  pro: Object.freeze({
    id: 'pro',
    monthly: 1000,
    daily: 30,
    priceLabel: '$2.99/mo',
    priceCents: 299,
  }),
});

export const CRED_TX_REASONS = Object.freeze([
  'signup_bonus',
  'daily_claim',
  'monthly_plan',
  'pass_unlock',
  'referral',
  'admin_adjustment',
]);

export function getMaxCredsBalance(env = {}) {
  const override = Number(env?.GATITA_MAX_CREDS_BALANCE);
  if (Number.isInteger(override) && override >= SIGNUP_BONUS_CREDS) return override;
  return MAX_CREDS_BALANCE;
}

export function getModelPassCost(modelId, fallback = null) {
  const id = String(modelId || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MODEL_PASS_COSTS, id)) {
    return MODEL_PASS_COSTS[id];
  }
  if (fallback !== null && fallback !== undefined) {
    const parsed = Math.trunc(Number(fallback));
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 1;
}

export function getTierCredGrants(planId) {
  const key = String(planId || '').trim().toLowerCase();
  return TIER_CRED_GRANTS[key] || TIER_CRED_GRANTS.free;
}

export function utcDateKey(nowMs = Date.now()) {
  const date = new Date(Number(nowMs));
  return date.toISOString().slice(0, 10);
}

export function nextUtcMidnightMs(nowMs = Date.now()) {
  const date = new Date(Number(nowMs));
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0);
}

export function clampCredsGrant(currentBalance, requestedAmount, maxBalance = MAX_CREDS_BALANCE) {
  const current = Math.max(0, Math.trunc(Number(currentBalance) || 0));
  const requested = Math.max(0, Math.trunc(Number(requestedAmount) || 0));
  const cap = Math.max(0, Math.trunc(Number(maxBalance) || MAX_CREDS_BALANCE));
  const headroom = Math.max(0, cap - current);
  const credited = Math.min(requested, headroom);
  const overflow = Math.max(0, requested - credited);
  return {
    currentBalance: current,
    requested,
    credited,
    newBalance: current + credited,
    overflow,
    capped: overflow > 0 || current >= cap,
    atCap: current >= cap,
    maxBalance: cap,
  };
}

export function formatPassCost(cost) {
  const value = Math.max(0, Math.trunc(Number(cost) || 0));
  if (value === 0) return 'Free';
  return value === 1 ? '1 Cred / hr' : `${value} Creds / hr`;
}

export function formatCreds(amount) {
  const value = Math.trunc(Number(amount) || 0);
  return `${value.toLocaleString('en-US')} ${Math.abs(value) === 1 ? 'Cred' : 'Creds'}`;
}

export function formatPassRemaining(remainingMs) {
  const ms = Math.max(0, Number(remainingMs) || 0);
  if (ms <= 0) return '0m left';
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return '<1m left';
  const mins = Math.ceil(ms / 60_000);
  return `${mins}m left`;
}
