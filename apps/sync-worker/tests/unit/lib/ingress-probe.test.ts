import { syncLog } from '@pazarsync/sync-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  INGRESS_PROBE_PATH,
  INGRESS_PROBE_TIMEOUT_MS,
  probeIngress,
} from '../../../src/lib/ingress-probe';

const BASE_URL = 'https://worker.example';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ingress probe constants', () => {
  it('probes the public health route under the /v1 base path', () => {
    expect(INGRESS_PROBE_PATH).toBe('/v1/health');
  });

  it('gives up after 5 seconds', () => {
    expect(INGRESS_PROBE_TIMEOUT_MS).toBe(5_000);
  });
});

describe('probeIngress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes for a 200 with a JSON body whose status is "ok"', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status: 'ok' }));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({ ok: true });
  });

  it('calls GET <base>/v1/health with the ngrok bypass header, a timeout signal and no redirect following', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status: 'ok' }));

    await probeIngress(BASE_URL, fetchImpl);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(`${BASE_URL}/v1/health`);
    expect(init?.method).toBe('GET');
    expect(init?.headers).toEqual({ 'ngrok-skip-browser-warning': '1' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.redirect).toBe('manual');
  });

  it('fails with reason "body" for a 200 with an HTML body (e.g. a tunnel interstitial page)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<!DOCTYPE html><html><body>Tunnel offline</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'body',
    });
  });

  it('fails with reason "body" for a 200 whose status field is not "ok"', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status: 'down' }));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'body',
    });
  });

  it('fails with reason "body" for a 200 whose JSON body is not an object', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse('ok'));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'body',
    });
  });

  it('fails with reason "http-status" and the status for a 404, even when the body says ok', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status: 'ok' }, 404));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'http-status',
      httpStatus: 404,
    });
  });

  it('still fails with reason "http-status" and logs the error (never throws) when freeing the body fails', async () => {
    const unreleasableBody = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error('cancel failed');
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(unreleasableBody, { status: 502 }));
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'http-status',
      httpStatus: 502,
    });
    expect(info).toHaveBeenCalledWith('webhook.ingress-probe-body-cancel-failed', {
      errorMessage: 'cancel failed',
    });
  });

  it('fails with reason "http-status" for a redirect instead of following it', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 301,
        headers: { Location: 'https://elsewhere.example/v1/health' },
      }),
    );

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'http-status',
      httpStatus: 301,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fails with reason "network" and the error message (never throws) when fetch rejects', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'network',
      errorMessage: 'fetch failed',
    });
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'CERT_HAS_EXPIRED'])(
    'appends the undici cause code %s to the network error message',
    async (code) => {
      const cause = Object.assign(new Error(`connect failed: ${code}`), { code });
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError('fetch failed', { cause }));

      await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
        ok: false,
        reason: 'network',
        errorMessage: `fetch failed (${code})`,
      });
    },
  );

  it.each([
    ['a cause with a non-string code', { code: 42 }],
    ['a cause with no code', new Error('socket hang up')],
    ['a string cause', 'ENOTFOUND'],
  ])('keeps the bare network error message for %s', async (_label, cause) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('fetch failed', { cause }));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'network',
      errorMessage: 'fetch failed',
    });
  });

  it('fails with reason "network" and the stringified value when fetch rejects with a non-Error', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue('connection reset');

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'network',
      errorMessage: 'connection reset',
    });
  });

  it('fails with reason "timeout" and the error message (never throws) when the request times out', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'timeout',
      errorMessage: 'The operation was aborted due to timeout',
    });
  });

  it('fails with reason "timeout" and the error message when the request is aborted', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'));

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'timeout',
      errorMessage: 'This operation was aborted',
    });
  });

  it('fails with reason "timeout" and the error message when the timeout fires while the body is read', async () => {
    const stalledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        );
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(stalledBody, { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'timeout',
      errorMessage: 'The operation was aborted due to timeout',
    });
  });

  it('fails with reason "network" and the cause code when the connection drops while the body is read', async () => {
    // undici's error when the socket closes mid-body.
    const droppedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }));
      },
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(droppedBody, { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

    await expect(probeIngress(BASE_URL, fetchImpl)).resolves.toStrictEqual({
      ok: false,
      reason: 'network',
      errorMessage: 'terminated (UND_ERR_SOCKET)',
    });
  });
});
