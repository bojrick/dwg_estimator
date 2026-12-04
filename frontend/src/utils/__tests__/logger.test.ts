import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _getBufferedCountForTests,
  _resetLoggerForTests,
  flushLogs,
  logError,
  logInfo,
} from '../logger';

describe('frontend structured logger', () => {
  beforeEach(() => {
    _resetLoggerForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    _resetLoggerForTests();
  });

  it('buffers INFO logs and flushes batch after 3s interval', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('window', { location: { pathname: '/', search: '' } });
    vi.stubGlobal('fetch', fetchMock);

    logInfo('cad_render', 'Opened plan 21', { plan_id: 21, duration_ms: 42 });
    expect(_getBufferedCountForTests()).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/logs/frontend');
    const body = JSON.parse(init.body);
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({
      level: 'INFO',
      category: 'cad_render',
      msg: 'Opened plan 21',
      plan_id: 21,
      duration_ms: 42,
    });
    expect(_getBufferedCountForTests()).toBe(0);
  });

  it('flushes immediately on ERROR', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    vi.stubGlobal('window', { location: { pathname: '/', search: '' } });
    vi.stubGlobal('fetch', fetchMock);

    logError('runtime_error', 'Canvas failed', { error_type: 'Error' });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(_getBufferedCountForTests()).toBe(0);
  });

  it('uses sendBeacon on unload flush', async () => {
    const sendBeaconMock = vi.fn().mockReturnValue(true);
    const fetchMock = vi.fn();
    vi.stubGlobal('navigator', { sendBeacon: sendBeaconMock });
    vi.stubGlobal('fetch', fetchMock);

    logInfo('estimator', 'Saved estimate');
    await flushLogs(true);
    expect(sendBeaconMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips logs referencing /api/logs/frontend to prevent recursion', () => {
    logError('api', 'POST /api/logs/frontend failed with HTTP 500', {
      route: '/api/logs/frontend',
    });
    expect(_getBufferedCountForTests()).toBe(0);
  });
});
