export const MAX_REJOIN_ATTEMPTS = 7;
export const STABLE_BRIDGE_MS = 60_000;
export const REJOIN_COOLDOWN_MS = 15 * 60_000;

const DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];

export function rejoinDelayMs(attempt) {
  const base = DELAYS_MS[Math.min(Math.max(attempt - 1, 0), DELAYS_MS.length - 1)];
  const spread = base * 0.2;
  return Math.round(base - spread + Math.random() * spread * 2);
}

export function shouldScheduleRejoinAttempt(attempt) {
  return attempt <= MAX_REJOIN_ATTEMPTS;
}
