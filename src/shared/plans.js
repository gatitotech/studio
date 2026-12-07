import { clamp } from './util.js';
import {
  getMaxCredsBalance,
  getTierCredGrants,
  PASS_DURATION_SECONDS,
  SIGNUP_BONUS_CREDS,
} from './credsConfig.js';

export const PLAN_IDS = ['free', 'plus', 'pro'];
export const DEFAULT_PLAN_ID = 'free';

export const WINDOW_IDS = {
  daily: 'daily',
  fiveHour: 'five_hour',
  weekly: 'weekly',
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

export const WINDOW_DEFINITIONS = {
  daily: { id: 'daily', label: '24-hour', shortLabel: '24h', durationMs: DAY },
  five_hour: { id: 'five_hour', label: '5-hour', shortLabel: '5h', durationMs: 5 * HOUR },
  weekly: { id: 'weekly', label: '7-day', shortLabel: '7d', durationMs: WEEK },
};

const BASE_PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    displayName: 'Free',
    sortOrder: 0,
    priceLabel: 'Free',
    priceCents: 0,
    reasoning: false,
    deepResearch: false,
    priorityQueue: false,
    monthlyCreds: getTierCredGrants('free').monthly,
    dailyCreds: getTierCredGrants('free').daily,
    windows: [
      { ...WINDOW_DEFINITIONS.daily, tokens: 24_000_000 },
      { ...WINDOW_DEFINITIONS.five_hour, tokens: 10_000_000 },
    ],
  },
  plus: {
    id: 'plus',
    name: 'Plus',
    displayName: 'Gatita Plus',
    sortOrder: 1,
    priceLabel: '$1.99/mo',
    priceCents: 199,
    reasoning: true,
    deepResearch: true,
    priorityQueue: false,
    monthlyCreds: getTierCredGrants('plus').monthly,
    dailyCreds: getTierCredGrants('plus').daily,
    windows: [
      { ...WINDOW_DEFINITIONS.weekly, tokens: 360_000_000 },
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    displayName: 'Gatita Pro',
    sortOrder: 2,
    priceLabel: '$2.99/mo',
    priceCents: 299,
    reasoning: true,
    deepResearch: true,
    priorityQueue: true,
    monthlyCreds: getTierCredGrants('pro').monthly,
    dailyCreds: getTierCredGrants('pro').daily,
    windows: [
      { ...WINDOW_DEFINITIONS.weekly, tokens: 720_000_000 },
    ],
  },
};

export function isPlanId(value) {
  return PLAN_IDS.includes(String(value || '').trim().toLowerCase());
}

export function normalizePlanId(value) {
  const id = String(value || '').trim().toLowerCase();
  return isPlanId(id) ? id : DEFAULT_PLAN_ID;
}

export function canUpgrade(fromPlanId, toPlanId) {
  return getPlan(toPlanId).sortOrder > getPlan(fromPlanId).sortOrder;
}

export function getPlan(planId) {
  return BASE_PLANS[normalizePlanId(planId)];
}

export function listPlans() {
  return PLAN_IDS.map((id) => getPlan(id));
}

const LIMIT_ENV = {
  free: {
    daily: 'GATITA_LIMIT_FREE_DAILY',
    five_hour: 'GATITA_LIMIT_FREE_FIVE_HOUR',
  },
  plus: { weekly: 'GATITA_LIMIT_PLUS_WEEKLY' },
  pro: { weekly: 'GATITA_LIMIT_PRO_WEEKLY' },
};

export function getPlanLimits(planId, env = {}) {
  const plan = getPlan(planId);
  const envNames = LIMIT_ENV[plan.id] || {};
  const windows = plan.windows.map((window) => {
    const envName = envNames[window.id];
    const override = envName ? Number(env[envName]) : NaN;
    const tokens = Number.isFinite(override) && override > 0 ? override : window.tokens;
    return {
      id: window.id,
      label: window.label,
      shortLabel: window.shortLabel,
      durationMs: window.durationMs,
      tokens,
    };
  });
  return { ...plan, windows };
}

export function serializePlan(planId, env = {}) {
  const plan = getPlanLimits(planId, env);
  return {
    id: plan.id,
    name: plan.name,
    displayName: plan.displayName,
    sortOrder: plan.sortOrder,
    priceLabel: plan.priceLabel,
    priceCents: plan.priceCents,
    reasoning: Boolean(plan.reasoning),
    deepResearch: Boolean(plan.deepResearch),
    priorityQueue: Boolean(plan.priorityQueue),
    monthlyCreds: plan.monthlyCreds,
    dailyCreds: plan.dailyCreds,
    signupBonusCreds: SIGNUP_BONUS_CREDS,
    maxCredsBalance: getMaxCredsBalance(env),
    passDurationSeconds: PASS_DURATION_SECONDS,
    windows: plan.windows.map((window) => ({
      id: window.id,
      label: window.label,
      shortLabel: window.shortLabel,
      durationMs: window.durationMs,
      tokens: window.tokens,
    })),
  };
}

export function serializePlans(env = {}) {
  return PLAN_IDS.map((id) => serializePlan(id, env));
}

export function getNextResetAt(oldestEventAt, window) {
  if (!oldestEventAt || !window?.durationMs) return null;
  return Number(oldestEventAt) + Number(window.durationMs);
}

export function buildWindowSnapshot({ window, used, oldestEventAt, now = Date.now() }) {
  const limit = Math.max(0, Number(window.tokens) || 0);
  const consumed = Math.max(0, Number(used) || 0);
  const remaining = Math.max(0, limit - consumed);
  const percent = limit > 0 ? clamp((consumed / limit) * 100, 0, 100) : 100;
  const resetAt = getNextResetAt(oldestEventAt, window);
  return {
    id: window.id,
    label: window.label,
    shortLabel: window.shortLabel,
    durationMs: window.durationMs,
    limit,
    used: consumed,
    remaining,
    percent,
    resetAt: resetAt && resetAt > now ? resetAt : null,
  };
}

export function mostRestrictiveWindow(windows) {
  const list = Array.isArray(windows) ? windows : [];
  if (!list.length) return null;
  return list.reduce((best, window) => {
    if (!best) return window;
    return window.remaining < best.remaining ? window : best;
  }, null);
}

export function planFromTierId(value) {
  return normalizePlanId(value);
}
