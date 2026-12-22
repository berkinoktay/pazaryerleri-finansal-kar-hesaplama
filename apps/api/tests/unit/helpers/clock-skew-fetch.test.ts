import { describe, expect, it, vi } from 'vitest';

import { createClockSkewFetch } from '../../helpers/clock-skew-fetch';

const URL_UNDER_TEST = 'http://localhost/rest/v1/orders';

function rejection(message: string): Response {
  return Response.json({ code: 'PGRST303', message, details: null, hint: null }, { status: 401 });
}

describe('createClockSkewFetch', () => {
  it('retries a token issued in the future until it is accepted', async () => {
    const base = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rejection('JWT issued at future'))
      .mockResolvedValueOnce(rejection('JWT issued at future'))
      .mockResolvedValueOnce(Response.json([{ id: 'a' }]));
    const init = { headers: { Authorization: 'Bearer token' } };

    const response = await createClockSkewFetch(base, 0)(URL_UNDER_TEST, init);

    expect(await response.json()).toEqual([{ id: 'a' }]);
    expect(base).toHaveBeenCalledTimes(3);
    expect(base).toHaveBeenLastCalledWith(URL_UNDER_TEST, init);
  });

  it.each([
    ['an expired token', () => rejection('JWT expired')],
    [
      'a policy denial',
      () => Response.json({ code: '42501', message: 'permission denied' }, { status: 403 }),
    ],
    ['a 401 without a JSON body', () => new Response('nope', { status: 401 })],
    ['an empty result', () => Response.json([])],
  ])('returns %s at once, with its body still readable', async (_name, answer) => {
    const base = vi.fn<typeof fetch>().mockImplementation(async () => answer());

    const response = await createClockSkewFetch(base, 0)(URL_UNDER_TEST);

    expect(base).toHaveBeenCalledTimes(1);
    expect(await response.text()).toBe(await answer().text());
  });

  it('gives the rejection back when the skew never ends', async () => {
    const base = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => rejection('JWT issued at future'));

    const response = await createClockSkewFetch(base, 0)(URL_UNDER_TEST);

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: 'JWT issued at future' });
    expect(base).toHaveBeenCalledTimes(11);
  });
});
