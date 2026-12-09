import { HTTPException } from 'hono/http-exception';

/** Throw a JSON-friendly HTTP error. */
export function fail(status: 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502, message: string): never {
  throw new HTTPException(status, { message });
}

export function toInt(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) fail(422, `${field} must be a whole number`);
  return n;
}

export function optInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  return toInt(value, field);
}

export function optNum(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) fail(422, `${field} must be a number`);
  return n;
}

export function reqStr(value: unknown, field: string, max = 500): string {
  if (typeof value !== 'string' || !value.trim()) fail(422, `${field} is required`);
  const s = value.trim();
  if (s.length > max) fail(422, `${field} is too long (max ${max} characters)`);
  return s;
}

export function optStr(value: unknown, max = 5000): string {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (s.length > max) fail(422, `Text is too long (max ${max} characters)`);
  return s;
}

export function bool01(value: unknown, fallback: 0 | 1): 0 | 1 {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;
}

/** Dollars (number or string like "160.50") to integer cents. */
export function dollarsToCents(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) fail(422, `${field} must be a positive dollar amount`);
  return Math.round(n * 100);
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MONTH_RE = /^\d{4}-\d{2}$/;
export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function reqDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(value + 'T00:00:00Z'))) {
    fail(422, `${field} must be a date (YYYY-MM-DD)`);
  }
  return value;
}

export function reqMonth(value: unknown, field = 'month'): string {
  if (typeof value !== 'string' || !MONTH_RE.test(value)) fail(422, `${field} must look like 2026-12`);
  return value;
}
