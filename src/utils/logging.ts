import { createHmac } from 'node:crypto';
import { isRecord } from './validation.js';

export function logReference(secret: string, kind: 'message' | 'contact', value: string): string {
  return createHmac('sha256', secret).update(`log:${kind}:${value}`).digest('hex');
}

const ERROR_NAMES = new Set(['AbortError', 'TimeoutError', 'SyntaxError', 'TypeError']);
const SYSTEM_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EIO',
  'EMFILE',
  'ENETUNREACH',
  'ENOENT',
  'ENOSPC',
  'ENOTFOUND',
  'EPERM',
  'EROFS',
  'ETIMEDOUT',
]);

function errorCode(error: Record<string, unknown>): string | undefined {
  const code = error.code;
  if (
    typeof code === 'string' &&
    (SYSTEM_CODES.has(code) ||
      /^(?:FST_ERR_|UND_ERR_)[A-Z0-9_]{1,48}$/.test(code) ||
      code === 'META_REQUEST_FAILED')
  ) {
    return code;
  }
  return undefined;
}

export function safeErrorDetails(error: unknown): Record<string, string | undefined> {
  if (!isRecord(error)) return { errorType: 'unknown' };
  const cause = isRecord(error.cause) ? error.cause : undefined;
  return {
    errorType: typeof error.name === 'string' && ERROR_NAMES.has(error.name) ? error.name : 'Error',
    errorCode: errorCode(error),
    causeCode: cause && errorCode(cause),
  };
}
