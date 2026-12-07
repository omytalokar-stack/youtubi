import { GoogleGenAI } from '@google/genai';

function getConfiguredKeys() {
  const numberedKeys = Object.entries(process.env)
    .map(([name, value]) => ({ match: name.match(/^GEMINI_API_KEY_(\d+)$/), value }))
    .filter(({ match, value }) => match && Number(match[1]) > 0 && typeof value === 'string')
    .sort((left, right) => Number(left.match[1]) - Number(right.match[1]))
    .map(({ value }) => value);
  const configuredKeys = [
    process.env.GEMINI_API_KEY,
    ...numberedKeys,
    ...(process.env.GEMINI_API_KEYS || '').split(/[,\r\n]+/)
  ].filter((key) => typeof key === 'string').map((key) => key.trim()).filter((key) => key && !isPlaceholderKey(key));
  return [...new Set(configuredKeys)];
}

let nextIndex = 0;
const modelFallbackStatuses = new Set([401, 403, 404, 408, 425, 429]);
const retryBackoffMs = 250;
const rateLimitBackoffMs = 500;
const keyCooldownUntil = new Map();
const keyCooldownMs = 60 * 1000;
export const GEMINI_HTTP_TIMEOUT_MS = 25_000;

export const GEMINI_TEXT_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite'
];

function isPlaceholderKey(key) {
  const normalized = key.toLowerCase()
    .replace(/[<>{}]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:your(?:\s+\w+){0,3}\s+(?:api\s+)?key(?:\s+here)?|(?:replace|insert|enter|change)\s+(?:your\s+)?(?:gemini\s+)?api\s+key(?:\s+here)?|(?:placeholder|example|sample)(?:\s+(?:api\s+)?key)?|change me(?: later)?|changeme|replace me|insert key|enter key)$/.test(normalized);
}

function statusCode(error) {
  if (!error || typeof error !== 'object') return undefined;
  const status = Number(error.status ?? error.response?.status);
  if (Number.isInteger(status) && status > 0) return status;
  const payload = errorPayload(error);
  const payloadStatus = Number(payload?.code);
  if (Number.isInteger(payloadStatus) && payloadStatus > 0) return payloadStatus;
  const details = `${error.code || ''} ${error.message || ''} ${error.cause?.code || ''} ${error.cause?.message || ''} ${payload?.status || ''} ${payload?.message || ''}`;
  if (/NOT_FOUND/i.test(details)) return 404;
  if (/RESOURCE_EXHAUSTED|quota exhausted|rate limit/i.test(details)) return 429;
  if (/UNAVAILABLE/i.test(details)) return 503;
  return undefined;
}

function errorPayload(error) {
  const candidates = [
    error?.response?.data,
    error?.data,
    error?.message,
    error?.cause?.message
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') {
      return candidate.error && typeof candidate.error === 'object' ? candidate.error : candidate;
    }
    if (typeof candidate !== 'string') continue;
    const jsonStart = candidate.indexOf('{');
    if (jsonStart < 0) continue;
    try {
      const parsed = JSON.parse(candidate.slice(jsonStart));
      if (parsed && typeof parsed === 'object') {
        return parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function isTransportFailure(error) {
  const details = [
    error?.name, error?.code, error?.message,
    error?.cause?.name, error?.cause?.code, error?.cause?.message
  ].filter(Boolean).join(' ').toLowerCase();
  return /exception\s+sending request|fetch failed|econnreset|etimedout|eai_again|enotfound|econnrefused|econnaborted|ehostunreach|epipe|socket hang up|und_err_(?:connect|headers|body)_timeout|aborterror|tls|dns|timed?\s*out|network error/.test(details);
}

function isFailedPrecondition(error) {
  const payload = errorPayload(error);
  const details = [
    error?.code,
    error?.message,
    error?.cause?.code,
    error?.cause?.message,
    error?.response?.data?.error?.status,
    error?.response?.data?.error?.message,
    payload?.status,
    payload?.message
  ].filter(Boolean).join(' ');
  return statusCode(error) === 400 && /FAILED_PRECONDITION/i.test(details);
}

function isInvalidApiKey(error) {
  const payload = errorPayload(error);
  const details = [
    error?.code,
    error?.message,
    error?.cause?.code,
    error?.cause?.message,
    payload?.status,
    payload?.message,
    payload?.reason
  ].filter(Boolean).join(' ');
  return /API_KEY_INVALID|invalid API key|API key is not valid|API key not valid/i.test(details);
}

function shouldRetryKey(error) {
  if (isTransportFailure(error)) return true;
  const status = statusCode(error);
  return isFailedPrecondition(error) || isInvalidApiKey(error) || (status === undefined
    ? /retryable http error|quota exhausted|rate limit/i.test(`${error?.message || ''} ${error?.cause?.message || ''}`)
    : modelFallbackStatuses.has(status) || status >= 500);
}

function shouldRetryModel(error) {
  return !isFailedPrecondition(error) && !isInvalidApiKey(error) && shouldRetryKey(error);
}

function shouldBackoff(error) {
  const status = statusCode(error);
  return status === 429 || status >= 500 || isTransportFailure(error) ||
    /retryable http error/i.test(error?.message || '');
}

function redactGeminiSecrets(value) {
  let safeValue = String(value ?? '');
  for (const secret of getConfiguredKeys()) {
    safeValue = safeValue.split(secret).join('[REDACTED]');
  }
  return safeValue
    .replace(/([?&]key=)[^&#\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
}

export function getGeminiErrorDetails(error) {
  const cause = error?.cause;
  const payload = errorPayload(error);
  return {
    status: statusCode(error),
    code: redactGeminiSecrets(error?.code ?? payload?.status),
    cause: redactGeminiSecrets(cause?.code || cause?.message),
    message: redactGeminiSecrets(error?.message || error)
  };
}

export function logGeminiRequestError(context, error) {
  console.error(`${context}: Gemini request failed`, getGeminiErrorDetails(error));
}

export function sanitizeGeminiError(error) {
  const details = getGeminiErrorDetails(error);
  const safeError = new Error(details.message || 'Gemini request failed.');
  safeError.name = error?.name || 'Error';
  if (details.status !== undefined) safeError.status = details.status;
  if (details.code !== undefined) safeError.code = details.code;
  if (error?.cause !== undefined) {
    safeError.cause = {
      ...(error.cause?.code !== undefined ? { code: redactGeminiSecrets(error.cause.code) } : {}),
      ...(error.cause?.message !== undefined ? { message: redactGeminiSecrets(error.cause.message) } : {})
    };
  }
  if (error?.geminiKeyFailoverExhausted === true) safeError.geminiKeyFailoverExhausted = true;
  return safeError;
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function selectAvailableKey(keys) {
  const now = Date.now();
  for (let offset = 0; offset < keys.length; offset += 1) {
    const index = (nextIndex + offset) % keys.length;
    const key = keys[index];
    if ((keyCooldownUntil.get(key) || 0) <= now) {
      nextIndex = (index + 1) % keys.length;
      return key;
    }
  }
  const key = keys[nextIndex];
  nextIndex = (nextIndex + 1) % keys.length;
  return key;
}

function putKeyOnCooldown(apiKey, error) {
  const status = statusCode(error);
  if ([401, 403, 429].includes(status) || isFailedPrecondition(error) || isInvalidApiKey(error)) {
    keyCooldownUntil.set(apiKey, Date.now() + keyCooldownMs);
  }
}

export function resetGeminiKeyStateForTests() {
  nextIndex = 0;
  keyCooldownUntil.clear();
}

export function createGeminiClient(apiKey) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: GEMINI_HTTP_TIMEOUT_MS }
  });
}

export async function withGeminiKey(operation, attempts, { logFailure = true } = {}) {
  const keys = getConfiguredKeys();
  if (!keys.length) throw new Error('Configure at least one Gemini API key.');
  const requestedAttempts = Number.isInteger(attempts) ? attempts : keys.length;
  const maxAttempts = Math.max(1, Math.min(requestedAttempts, keys.length));
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const key = selectAvailableKey(keys);
    try {
      const result = await operation(key);
      keyCooldownUntil.delete(key);
      return result;
    } catch (error) {
      lastError = error;
      if (!shouldRetryKey(error)) {
        if (logFailure) logGeminiRequestError('Gemini key request failed', error);
        throw sanitizeGeminiError(error);
      }
      putKeyOnCooldown(key, error);
    }
  }
  if (lastError && logFailure) logGeminiRequestError('Gemini key rotation exhausted', lastError);
  const safeError = sanitizeGeminiError(lastError || new Error('Gemini request failed.'));
  if (lastError && maxAttempts === keys.length) safeError.geminiKeyFailoverExhausted = true;
  throw safeError;
}

export async function withGeminiModels(models, operation) {
  if (!Array.isArray(models) || !models.length || models.some((model) => typeof model !== 'string' || !model.trim())) {
    throw new TypeError('At least one valid Gemini model is required.');
  }
  let lastError;
  for (let index = 0; index < models.length; index += 1) {
    try {
      return await withGeminiKey((apiKey) => operation(apiKey, models[index]), undefined, { logFailure: false });
    } catch (error) {
      lastError = error;
      const status = statusCode(error);
      if (!shouldRetryModel(error) || index + 1 === models.length) {
        logGeminiRequestError('Gemini model and key failover exhausted', error);
        throw sanitizeGeminiError(error);
      }
      if (shouldBackoff(error)) {
        await delay(status === 429 ? rateLimitBackoffMs : retryBackoffMs);
      }
    }
  }
  throw sanitizeGeminiError(lastError || new Error('Gemini model fallback failed.'));
}
