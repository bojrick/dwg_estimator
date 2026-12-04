export type LogLevel = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';
export type LogCategory = 'runtime_error' | 'api' | 'cad_render' | 'estimator';

export interface LogMeta {
  request_id?: string;
  plan_id?: number;
  route?: string;
  duration_ms?: number;
  status_code?: number;
  error_type?: string;
  stack?: string;
  extra?: Record<string, unknown>;
}

export interface FrontendLogEvent extends LogMeta {
  ts: string;
  level: LogLevel;
  category: LogCategory;
  msg: string;
  session_id: string;
}

const LOG_ENDPOINT_PATH = '/api/logs/frontend';
const MAX_BUFFER_EVENTS = 15;
const MAX_QUEUE_CAP = 100;
const FLUSH_INTERVAL_MS = 3000;

function getIngestUrl(): string {
  const env = (import.meta as any).env || {};
  const base = String(env.VITE_API_BASE_URL || '').replace(/\/$/, '');
  return `${base}${LOG_ENDPOINT_PATH}`;
}

function makeUuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const SESSION_ID = makeUuid();
let buffer: FrontendLogEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let handlersInstalled = false;

function scheduleFlush(): void {
  if (flushTimer !== null || typeof window === 'undefined') return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushLogs(false);
  }, FLUSH_INTERVAL_MS);
}

function getAuthHeader(): Record<string, string> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem('planvault_auth_session');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed?.access_token) {
      return { Authorization: `Bearer ${parsed.access_token}` };
    }
  } catch {
    // Ignore storage read errors
  }
  return {};
}

export async function flushLogs(useBeacon = false): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (buffer.length === 0) return;

  const batch = buffer.splice(0, 50);
  const url = getIngestUrl();
  const payload = JSON.stringify({ events: batch });

  if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const ok = navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
      if (ok) return;
    } catch {
      // Fall through to fetch
    }
  }

  if (typeof fetch !== 'function') return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeader(),
      },
      body: payload,
      keepalive: useBeacon,
    });
  } catch {
    // Never throw or re-log from logger transport
  }
}

export function emitLog(
  level: LogLevel,
  category: LogCategory,
  msg: string,
  meta: LogMeta = {}
): void {
  // Recursion guard: never log failures originating from the log ingest endpoint
  if (
    (meta.route && meta.route.includes(LOG_ENDPOINT_PATH)) ||
    msg.includes(LOG_ENDPOINT_PATH)
  ) {
    return;
  }

  const route =
    meta.route ??
    (typeof window !== 'undefined' ? window.location.pathname + window.location.search : undefined);

  const event: FrontendLogEvent = {
    ts: new Date().toISOString(),
    level,
    category,
    msg: msg.slice(0, 2000),
    session_id: SESSION_ID,
    ...meta,
    route: route ? route.slice(0, 512) : undefined,
    stack: meta.stack ? meta.stack.slice(0, 8000) : undefined,
  };

  if (buffer.length >= MAX_QUEUE_CAP) {
    buffer.shift();
  }
  buffer.push(event);

  if (level === 'ERROR' || buffer.length >= MAX_BUFFER_EVENTS) {
    void flushLogs(false);
  } else {
    scheduleFlush();
  }
}

export function logInfo(category: LogCategory, msg: string, meta?: LogMeta): void {
  emitLog('INFO', category, msg, meta);
}

export function logWarn(category: LogCategory, msg: string, meta?: LogMeta): void {
  emitLog('WARNING', category, msg, meta);
}

export function logError(category: LogCategory, msg: string, meta?: LogMeta): void {
  emitLog('ERROR', category, msg, meta);
}

export function installGlobalErrorHandlers(): void {
  if (handlersInstalled || typeof window === 'undefined') return;
  handlersInstalled = true;

  window.addEventListener('error', (event: ErrorEvent) => {
    const err = event.error as Error | undefined;
    logError('runtime_error', event.message || err?.message || 'Uncaught window error', {
      error_type: err?.name || 'ErrorEvent',
      stack: err?.stack || `${event.filename || ''}:${event.lineno}:${event.colno}`,
    });
  });

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string'
        ? reason
        : 'Unhandled promise rejection';
    logError('runtime_error', msg, {
      error_type: reason instanceof Error ? reason.name : 'UnhandledRejection',
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  window.addEventListener('pagehide', () => {
    void flushLogs(true);
  });

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        void flushLogs(true);
      }
    });
  }
}

export function _resetLoggerForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  buffer = [];
  handlersInstalled = false;
}

export function _getBufferedCountForTests(): number {
  return buffer.length;
}
