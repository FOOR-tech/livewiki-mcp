/**
 * Remove credential-shaped substrings from text that might be logged or returned
 * as an error. Page content returned to an authenticated caller is not passed
 * through this function.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\blw_[A-Za-z0-9._~-]{4,}/gi, 'lw_[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]');
}
