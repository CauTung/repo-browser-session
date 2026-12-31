/**
 * Secret scrubbing, sensitive origin lists, and file integrity helpers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

export const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'apikey',
  'api_key',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'code',
  'session',
  'session_id',
  'jwt',
  'client_secret',
  'private_key',
  'x-api-key',
]);

export const PAYMENT_HOSTS = [
  'checkout.stripe.com',
  'pay.stripe.com',
  'paypal.com',
  'checkout.paypal.com',
  'adyen.com',
  'braintreegateway.com',
  'pay.google.com',
  'pay.shopify.com',
];

export const VAULT_HOSTS = [
  'vault.bitwarden.com',
  '1password.com',
  'my.1password.com',
  'lastpass.com',
  'dashlane.com',
  'keepersecurity.com',
  'nordpass.com',
];

export const IDENTITY_PROVIDER_HOSTS = [
  'accounts.google.com',
  'myaccount.google.com',
  'login.microsoftonline.com',
  'appleid.apple.com',
  'idmsa.apple.com',
  'okta.com',
  'auth0.com',
];

/**
 * Match a hostname exactly or as a subdomain of any entry in `hosts` (case-insensitive).
 */
export function matchesHostList(hostname, hosts) {
  const normalized = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!normalized || !Array.isArray(hosts)) return false;
  return hosts.some((entry) => {
    const h = String(entry || '').toLowerCase().replace(/\.+$/, '');
    return h && (normalized === h || normalized.endsWith(`.${h}`));
  });
}

/**
 * Redact URL userinfo and sensitive query parameter values.
 * Returns the original string unchanged if it is not a valid URL or contains no sensitive parts.
 */
export function scrubUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return urlStr;
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return urlStr;
  }

  let changed = false;
  if (u.username) {
    u.username = 'REDACTED';
    changed = true;
  }
  if (u.password) {
    u.password = 'REDACTED';
    changed = true;
  }

  const keysToRedact = [];
  for (const key of u.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      keysToRedact.push(key);
    }
  }
  if (keysToRedact.length > 0) {
    const uniqueKeys = [...new Set(keysToRedact)];
    for (const key of uniqueKeys) {
      const count = u.searchParams.getAll(key).length;
      u.searchParams.delete(key);
      for (let i = 0; i < count; i += 1) {
        u.searchParams.append(key, 'REDACTED');
      }
    }
    changed = true;
  }

  if (!changed) return urlStr;
  return u.toString().replace(/=REDACTED(?=&|#|$)/g, '=[REDACTED]');
}

const INLINE_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const BASIC_RE = /\bBasic\s+[A-Za-z0-9+/=]{4,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_HEADER_RE = /\b(authorization|cookie|set-cookie)\s*([:=])\s*([^\r\n;]+)/gi;

/**
 * Redact inline URL secrets, Authorization schemes, JWTs, and sensitive header assignments.
 */
export function scrubSecrets(text) {
  if (typeof text !== 'string' || !text) return String(text ?? '');
  return text
    .replace(INLINE_URL_RE, (match) => scrubUrl(match))
    .replace(SENSITIVE_HEADER_RE, (_m, header, sep) => `${header}${sep} [REDACTED]`)
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(BASIC_RE, 'Basic [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]');
}

/**
 * Compute hex SHA-256 hash for a file, returning null on read error.
 */
export function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}
