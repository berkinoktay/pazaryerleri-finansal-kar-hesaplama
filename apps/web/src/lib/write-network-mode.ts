import type { NetworkMode } from '@tanstack/react-query';

/**
 * Network mode of the cost and desi writes. 'always' sends the write at once: offline it
 * fails with NETWORK_ERROR (silent while the offline banner shows) and rolls its optimistic
 * patch back, instead of pausing with every dialog stuck pending and running later, after the
 * seller closed the surface that started it. The today's-impact preview in front of these
 * writes uses it too (the gate and the note share one entry); being a query, it fails after
 * its one retry, about a second later. One wait remains: when the session is about to
 * expire, the request first tries to refresh the access token, which can hold the write for
 * about 30 seconds and end in AUTH_UNAVAILABLE instead.
 */
export const WRITE_NETWORK_MODE: NetworkMode = 'always';
