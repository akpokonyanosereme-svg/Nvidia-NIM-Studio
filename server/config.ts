export interface ServerConfig {
  port: number;
  nvidiaApiKey: string;
  nvidiaBaseUrl: string;
  nvidiaModel: string;
  nvidiaEmbedModel: string;
  isConfigured: boolean;
  allowedOrigins: Set<string>;
  requestTimeoutMs: number;
  ttfbTimeoutMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
}

export interface ConfigValidationResult {
  config: ServerConfig;
  warnings: string[];
  errors: string[];
}

const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
const DEFAULT_NVIDIA_MODEL = 'qwen/qwen4-35b-a3b';
const LEGACY_UNAVAILABLE_MODELS = new Set([
  'meta/llama-3.1-8b-instruct',
  'z-ai/glm-5.3-flash',
]);
const DEFAULT_PORT = 3000;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_TTFB_TIMEOUT_MS = 15_000;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_MAX = 20;

function stripQuotes(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number | null {
  const cleaned = stripQuotes(raw);
  if (!cleaned) {
    return fallback;
  }
  const parsed = Number(cleaned);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function normalizeBaseUrl(raw: string | undefined): { url: string | null; error?: string } {
  const cleaned = stripQuotes(raw);
  const candidate = cleaned || DEFAULT_NVIDIA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { url: null, error: 'NVIDIA_BASE_URL must be a valid URL.' };
  }

  const isLocalhost =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return { url: null, error: 'NVIDIA_BASE_URL must use HTTPS (HTTP allowed only for localhost).' };
  }

  return { url: candidate.replace(/\/+$/, '') };
}

function buildAllowedOrigins(env: Record<string, string | undefined>, port: number): Set<string> {
  const origins = new Set<string>([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);

  const addOrigin = (candidate: string | undefined) => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  };

  addOrigin(env.APP_URL);
  if (env.ALLOWED_ORIGINS) {
    for (const part of env.ALLOWED_ORIGINS.split(',')) {
      addOrigin(part);
    }
  }

  return origins;
}

export function validateServerConfig(
  env: Record<string, string | undefined> = process.env
): ConfigValidationResult {
  const warnings: string[] = [];
  const errors: string[] = [];

  const portSource = env.NODE_ENV === 'production' ? (env.APP_PORT ?? env.PORT) : env.APP_PORT;
  const port = parsePositiveInt(portSource, DEFAULT_PORT, 1, 65535);
  if (port === null) {
    errors.push('PORT must be an integer between 1 and 65535.');
  }
  const effectivePort = port ?? DEFAULT_PORT;

  const baseUrlResult = normalizeBaseUrl(env.NVIDIA_BASE_URL);
  if (!baseUrlResult.url) {
    errors.push(baseUrlResult.error ?? 'Invalid NVIDIA_BASE_URL.');
  }

  const rawModel = stripQuotes(env.NVIDIA_MODEL);
  let nvidiaModel = rawModel || DEFAULT_NVIDIA_MODEL;
  if (!/^[a-zA-Z0-9._:/-]+$/.test(nvidiaModel) || nvidiaModel.length > 120) {
    errors.push('NVIDIA_MODEL contains invalid characters or exceeds 120 characters.');
    nvidiaModel = DEFAULT_NVIDIA_MODEL;
  } else if (LEGACY_UNAVAILABLE_MODELS.has(nvidiaModel)) {
    warnings.push(
      `NVIDIA_MODEL "${nvidiaModel}" is retired or consistently times out; defaulting to "${DEFAULT_NVIDIA_MODEL}".`
    );
    nvidiaModel = DEFAULT_NVIDIA_MODEL;
  }

  const requestTimeoutMs = parsePositiveInt(
    env.NVIDIA_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    500,
    300_000
  );
  if (requestTimeoutMs === null) {
    errors.push('NVIDIA_TIMEOUT_MS must be an integer between 500 and 300000.');
  }

  const ttfbTimeoutMs = parsePositiveInt(
    env.NVIDIA_TTFB_TIMEOUT_MS,
    DEFAULT_TTFB_TIMEOUT_MS,
    500,
    120_000
  );
  if (ttfbTimeoutMs === null) {
    errors.push('NVIDIA_TTFB_TIMEOUT_MS must be an integer between 500 and 120000.');
  }

  const rateLimitWindowMs = parsePositiveInt(
    env.RATE_LIMIT_WINDOW_MS,
    DEFAULT_RATE_WINDOW_MS,
    1000,
    3_600_000
  );
  if (rateLimitWindowMs === null) {
    errors.push('RATE_LIMIT_WINDOW_MS must be an integer between 1000 and 3600000.');
  }

  const rateLimitMaxRequests = parsePositiveInt(
    env.RATE_LIMIT_MAX_REQUESTS,
    DEFAULT_RATE_MAX,
    1,
    1000
  );
  if (rateLimitMaxRequests === null) {
    errors.push('RATE_LIMIT_MAX_REQUESTS must be an integer between 1 and 1000.');
  }

  const nvidiaApiKey = stripQuotes(env.NVIDIA_API_KEY);
  const isConfigured = nvidiaApiKey.length > 0 && nvidiaApiKey !== 'MY_NVIDIA_API_KEY';

  if (!isConfigured) {
    warnings.push(
      'NVIDIA_API_KEY is not set. Inference requests to /api/chat will return 503 until configured.'
    );
  }

  const rawEmbedModel = stripQuotes(env.NVIDIA_EMBED_MODEL);
  let nvidiaEmbedModel = rawEmbedModel;
  if (
    nvidiaEmbedModel.length > 0 &&
    (!/^[a-zA-Z0-9._:/-]+$/.test(nvidiaEmbedModel) || nvidiaEmbedModel.length > 120)
  ) {
    errors.push('NVIDIA_EMBED_MODEL contains invalid characters or exceeds 120 characters.');
    nvidiaEmbedModel = '';
  }

  const config: ServerConfig = {
    port: effectivePort,
    nvidiaApiKey: isConfigured ? nvidiaApiKey : '',
    nvidiaBaseUrl: baseUrlResult.url ?? DEFAULT_NVIDIA_BASE_URL,
    nvidiaModel,
    nvidiaEmbedModel,
    isConfigured,
    allowedOrigins: buildAllowedOrigins(env, effectivePort),
    requestTimeoutMs: requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    ttfbTimeoutMs: ttfbTimeoutMs ?? DEFAULT_TTFB_TIMEOUT_MS,
    rateLimitWindowMs: rateLimitWindowMs ?? DEFAULT_RATE_WINDOW_MS,
    rateLimitMaxRequests: rateLimitMaxRequests ?? DEFAULT_RATE_MAX,
  };

  return { config, warnings, errors };
}

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env
): ServerConfig {
  const { config, warnings, errors } = validateServerConfig(env);
  for (const error of errors) {
    console.warn(`[config] ${error} Using safe fallback default.`);
  }
  for (const warning of warnings) {
    console.warn(`[config] ${warning}`);
  }
  return config;
}
