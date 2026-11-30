import { DIGITS_ONLY_PATTERN } from '../constants/patterns.js';

/** Representação interna de telefones: somente os dígitos recebidos. */
export function normalizePhoneNumber(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const digits = value.replace(/^\s*\+/, '').trim();
  return DIGITS_ONLY_PATTERN.test(digits) ? digits : undefined;
}
