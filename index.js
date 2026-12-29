import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const name = 'dsh-static-token';
export const inject = ['connection', 'connection:authentication', 'webServer'];

const TOKEN_QUERY = 'token';
const COOKIE_PREFIX = 'dsh-static-';
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TOKEN_LENGTH = 16;

function resolveToken(config) {
  const fromEnv = process.env.DSH_WEB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const fromConfig = config?.token;
  return typeof fromConfig === 'string' && fromConfig.trim() ? fromConfig.trim() : undefined;
}

function resolveMaxAgeDays(config) {
  const days = config?.cookieMaxAgeDays;
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : 30;
}

function tokenMatches(actual, expected) {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function encodeBase64Url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function decodeBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/u.test(text)) return undefined;
  try {
    return Buffer.from(text, 'base64url');
  } catch {
    return undefined;
  }
}

function authorityOf(headers, secure) {
  const host = headerValue(headers, 'host');
  if (!host || /[\s/\\?#@]/u.test(host)) return undefined;
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`);
    return secure ? url.origin : url.host;
  } catch {
    return undefined;
  }
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function cookieName(authority) {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest());
}

function parseCookies(header) {
  if (!header) return [];
  const pairs = [];
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=');
    if (at !== -1) pairs.push([segment.slice(0, at).trim(), segment.slice(at + 1).trim()]);
  }
  return pairs;
}

function sign(payload, key) {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
  return `v1.${body}.${encodeBase64Url(createHmac('sha256', key).update(body).digest())}`;
}

function verify(value, key) {
  const parts = typeof value === 'string' ? value.split('.') : [];
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined;
  const [, body, encodedSignature] = parts;
  const actual = decodeBase64Url(encodedSignature);
  const expected = createHmac('sha256', key).update(body).digest();
  if (actual === undefined || actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) return undefined;
  const bytes = decodeBase64Url(body);
  if (bytes === undefined) return undefined;
  try {
    const payload = JSON.parse(bytes.toString('utf8'));
    if (!payload || typeof payload.authority !== 'string' || typeof payload.nonce !== 'string'
      || !Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt)) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

/**
 * Static launch-token support for DSH >= 0.4.0.
 *
 * Before 0.4.0 the host exposed `ctx.connection.browserAuth.launchToken`;
 * since 0.4.0 `BrowserAuth` is a private local of the
 * `@deepseek-ai/dsh-host-authentication-token` plugin and `ctx.connection`
 * only exposes the `connection:authentication` registry. This plugin
 * therefore does two things:
 *
 * 1. Prepends a `webserver/request` handler (registered with
 *    `{ prepend: true }`, so it runs before host-authentication-token's
 *    handler regardless of plugin load order). A `GET /?token=<static>`
 *    matching the configured token mints this plugin's own HMAC-signed
 *    cookie and redirects to `./`, mirroring the built-in exchange. Any
 *    other token (or none) falls through with `next()` so the process
 *    launch token keeps working unchanged.
 * 2. Registers a `connection:authentication` provider accepting the static
 *    token as a query parameter and this plugin's signed cookie, so
 *    `/api/*` and other `auth: required` routes admit it after the index
 *    exchange. The built-in provider is registered first and still wins
 *    for its own signed cookies.
 *
 * The cookie signing key is derived from the static token itself
 * (`sha256(token)`), so no extra secret has to be stored; a token rotation
 * invalidates outstanding cookies, exactly like a launch-token change.
 */
export function apply(ctx, config) {
  const token = resolveToken(config);
  if (token && token.length < MIN_TOKEN_LENGTH) {
    throw new Error('[dsh-static-token] static token must be at least 16 characters long');
  }
  if (!token) {
    ctx.logger?.warn?.('[dsh-static-token] no token configured (DSH_WEB_TOKEN or config.token); plugin inactive');
    return;
  }

  const maxAgeDays = resolveMaxAgeDays(config);
  const maxAgeMs = maxAgeDays * DAY_MS;
  const key = createHash('sha256').update(token).digest();

  // Legacy (< 0.4.0) path, kept for profiles still on the old shape.
  if (ctx.connection?.browserAuth) {
    ctx.connection.browserAuth.launchToken = token;
  }

  const secure = () => ctx.get?.('webServer')?.protocol === 'https:';

  // One Peer per credential, released when its last carrier closes. The host's
  // own provider behaves the same way (TokenLoginPeers keeps one Peer per
  // login fingerprint); minting a Peer per request would leak one Peer scope
  // per authenticated call.
  const leases = new Map();
  const discard = (peer) => { void Promise.resolve(peer.dispose?.()).catch(() => {}) };
  const release = (fingerprint, lease) => {
    if (lease.carriers.size !== 0 || leases.get(fingerprint) !== lease) return;
    leases.delete(fingerprint);
    discard(lease.peer);
  };
  const peerFor = (fingerprint, request) => {
    let lease = leases.get(fingerprint);
    if (lease !== undefined && lease.peer.signal?.aborted) {
      leases.delete(fingerprint);
      lease = undefined;
    }
    if (lease === undefined) {
      const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } });
      lease = { peer, carriers: new Set() };
      leases.set(fingerprint, lease);
      peer.signal?.addEventListener?.('abort', () => {
        lease.carriers.clear();
        if (leases.get(fingerprint) === lease) leases.delete(fingerprint);
      }, { once: true });
    }
    const carrier = request?.socket;
    if (carrier && typeof carrier.once === 'function' && !lease.carriers.has(carrier)) {
      lease.carriers.add(carrier);
      carrier.once('close', () => {
        lease.carriers.delete(carrier);
        release(fingerprint, lease);
      });
    }
    return lease.peer;
  };
  ctx.effect?.(() => () => {
    for (const lease of leases.values()) discard(lease.peer);
    leases.clear();
  }, 'dsh-static-token: static token Peers');

  const authenticate = (request) => {
    if (request?.signal?.aborted || request?.socket?.destroyed) return undefined;
    const url = request?.url ? new URL(request.url, 'http://dsh.invalid') : undefined;
    if (url && request.method === 'GET') {
      const tokens = url.searchParams.getAll(TOKEN_QUERY);
      if (tokens.length === 1 && tokenMatches(tokens[0], token)) return peerFor('query', request);
    }
    const authority = authorityOf(request?.headers, secure());
    if (authority === undefined) return undefined;
    const cookie = parseCookies(headerValue(request?.headers, 'cookie'))
      .find(([candidate]) => candidate === cookieName(authority))?.[1];
    const payload = cookie && verify(cookie, key);
    if (!payload || payload.authority !== authority) return undefined;
    const now = Date.now();
    if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt - payload.issuedAt > maxAgeMs) return undefined;
    return peerFor(`cookie:${payload.nonce}`, request);
  };

  ctx.connection?.authentication?.register?.({ authenticate });

  ctx.on('webserver/request', async (request, response, next) => {
    const url = request?.url ? new URL(request.url, 'http://dsh.invalid') : undefined;
    if (!url || url.pathname !== '/' || request.method !== 'GET' || !url.searchParams.has(TOKEN_QUERY)) {
      await next();
      return;
    }
    const tokens = url.searchParams.getAll(TOKEN_QUERY);
    if (tokens.length !== 1 || !tokenMatches(tokens[0], token)) {
      await next();
      return;
    }
    const authority = authorityOf(request.headers, secure());
    if (authority === undefined) {
      await next();
      return;
    }
    const issuedAt = Date.now();
    const payload = {
      authority,
      nonce: encodeBase64Url(randomBytes(16)),
      issuedAt,
      expiresAt: issuedAt + maxAgeMs,
    };
    const isSecure = secure();
    const value = sign(payload, key);
    const cookie = `${cookieName(authority)}=${value}; Max-Age=${Math.floor(maxAgeMs / 1000)}; Path=/; Expires=${new Date(payload.expiresAt).toUTCString()}; HttpOnly; SameSite=Strict${isSecure ? '; Secure' : ''}`;
    response.writeHead(303, {
      'cache-control': 'no-store',
      location: './',
      'referrer-policy': 'no-referrer',
      'set-cookie': cookie,
    });
    response.end();
  }, { prepend: true });
}
