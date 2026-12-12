import { describe, expect, it } from 'vitest';

import { ApiError, authUnavailableError, networkError, throwApiError } from '@/lib/api-error';

describe('ApiError', () => {
  it('carries status + code + detail + problem', () => {
    const err = new ApiError(404, 'NOT_FOUND', 'Order not found', {
      type: 'https://api.pazarsync.com/errors/not-found',
      title: 'Not found',
      status: 404,
      code: 'NOT_FOUND',
      detail: 'Order not found',
    });
    expect(err.status).toBe(404);
    expect(err.code).toBe('NOT_FOUND');
    expect(err.detail).toBe('Order not found');
    expect(err.problem.code).toBe('NOT_FOUND');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('NOT_FOUND');
  });
});

describe('throwApiError', () => {
  it('throws ApiError with fields lifted from a ProblemDetails body', () => {
    const body = {
      type: 'https://api.pazarsync.com/errors/validation',
      title: 'Validation',
      status: 422,
      code: 'VALIDATION_ERROR',
      detail: 'name too short',
    };
    const response = new Response(JSON.stringify(body), { status: 422 });
    expect(() => throwApiError(body, response)).toThrow(ApiError);
    try {
      throwApiError(body, response);
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(422);
      expect((err as ApiError).code).toBe('VALIDATION_ERROR');
    }
  });

  it('falls back to UNKNOWN_ERROR when the body is not a ProblemDetails', () => {
    const response = new Response('boom', { status: 500 });
    try {
      throwApiError('boom', response);
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('UNKNOWN_ERROR');
      expect((err as ApiError).status).toBe(500);
    }
  });

  it('uses 0 as status when response is undefined (network failure)', () => {
    try {
      throwApiError(undefined, undefined);
    } catch (err) {
      expect((err as ApiError).code).toBe('NETWORK_ERROR');
      expect((err as ApiError).status).toBe(0);
    }
  });

  it('exposes problem.meta.requestId as ApiError.requestId', () => {
    const requestId = '3d2c3b1a-5a7d-4f62-b1a0-1e5a9b6a1234';
    const body = {
      type: 'https://api.pazarsync.com/errors/not-found',
      title: 'Not Found',
      status: 404,
      code: 'NOT_FOUND',
      detail: 'nope',
      meta: { requestId },
    };
    const response = new Response(JSON.stringify(body), {
      status: 404,
      headers: { 'X-Request-Id': requestId },
    });

    try {
      throwApiError(body, response);
    } catch (err) {
      expect((err as ApiError).requestId).toBe(requestId);
    }
  });

  it('falls back to X-Request-Id header for non-ProblemDetails bodies', () => {
    const requestId = 'proxy-generated-id-123';
    const response = new Response('<html>boom</html>', {
      status: 502,
      headers: { 'X-Request-Id': requestId },
    });

    try {
      throwApiError('<html>boom</html>', response);
    } catch (err) {
      expect((err as ApiError).code).toBe('UNKNOWN_ERROR');
      expect((err as ApiError).requestId).toBe(requestId);
    }
  });

  it('leaves requestId undefined when no meta or header is present', () => {
    const body = {
      type: 'https://api.pazarsync.com/errors/not-found',
      title: 'Not Found',
      status: 404,
      code: 'NOT_FOUND',
      detail: 'nope',
    };
    const response = new Response(JSON.stringify(body), { status: 404 });

    try {
      throwApiError(body, response);
    } catch (err) {
      expect((err as ApiError).requestId).toBeUndefined();
    }
  });

  it('lifts the Retry-After header into ApiError.retryAfterSeconds on a 429', () => {
    const body = {
      type: 'https://api.pazarsync.com/errors/rate-limited',
      title: 'Too many requests',
      status: 429,
      code: 'RATE_LIMITED',
      detail: 'Manual sync triggered before cooldown elapsed',
    };
    const response = new Response(JSON.stringify(body), {
      status: 429,
      headers: { 'Retry-After': '300' },
    });

    try {
      throwApiError(body, response);
    } catch (err) {
      expect((err as ApiError).code).toBe('RATE_LIMITED');
      expect((err as ApiError).retryAfterSeconds).toBe(300);
    }
  });

  it('leaves retryAfterSeconds undefined when no Retry-After header is present', () => {
    const body = {
      type: 'https://api.pazarsync.com/errors/not-found',
      title: 'Not Found',
      status: 404,
      code: 'NOT_FOUND',
      detail: 'nope',
    };
    const response = new Response(JSON.stringify(body), { status: 404 });

    try {
      throwApiError(body, response);
    } catch (err) {
      expect((err as ApiError).retryAfterSeconds).toBeUndefined();
    }
  });
});

describe('authUnavailableError', () => {
  it('authUnavailableError builds a 503 ApiError with the AUTH_UNAVAILABLE code', () => {
    const err = authUnavailableError();

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(err.code).toBe('AUTH_UNAVAILABLE');
    expect(err.problem.type).toBe('https://api.pazarsync.com/errors/auth-unavailable');
    expect(err.retryAfterSeconds).toBeUndefined();
    expect(err.requestId).toBeUndefined();
  });
});

describe('networkError', () => {
  it('builds a status 0 ApiError with the NETWORK_ERROR code', () => {
    const err = networkError();

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
    expect(err.code).toBe('NETWORK_ERROR');
    expect(err.problem.code).toBe('NETWORK_ERROR');
    expect(err.problem.status).toBe(0);
    expect(err.problem.type).toBe('https://api.pazarsync.com/errors/network');
    expect(err.retryAfterSeconds).toBeUndefined();
    expect(err.requestId).toBeUndefined();
    expect(err.cause).toBeUndefined();
  });

  it('keeps the rejected fetch error as its cause', () => {
    const fetchError = new TypeError('fetch failed');

    expect(networkError(fetchError).cause).toBe(fetchError);
  });
});
