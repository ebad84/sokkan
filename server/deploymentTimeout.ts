import { getSetting } from './db.ts';

export const DEPLOYMENT_TIMEOUT_KEY = 'deployment_timeout_minutes';
export const DEFAULT_DEPLOYMENT_TIMEOUT_MINUTES = 60;
export const MAX_DEPLOYMENT_TIMEOUT_MINUTES = 1440;

/** 0 disables the per-command timeout. */
export function isValidDeploymentTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_DEPLOYMENT_TIMEOUT_MINUTES;
}

export function getDeploymentTimeoutMinutes(): number {
  const raw = getSetting(DEPLOYMENT_TIMEOUT_KEY);
  if (raw === null || raw.trim() === '') return DEFAULT_DEPLOYMENT_TIMEOUT_MINUTES;
  const value = Number(raw);
  return isValidDeploymentTimeout(value) ? value : DEFAULT_DEPLOYMENT_TIMEOUT_MINUTES;
}

export function deploymentTimeoutSignal(minutes: number): AbortSignal | undefined {
  return minutes === 0 ? undefined : AbortSignal.timeout(minutes * 60_000);
}
