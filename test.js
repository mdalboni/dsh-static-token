import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apply } from './index.js';

const TOKEN = 'test-static-token-0123456789abcdef';
const WRONG = 'wrong-static-token-0123456789abcde';

function makeCtx({ withAuth = true, withBrowserAuth = false, protocol = 'http:' } = {}) {
  const handlers = new Map();
  const providers = [];
  const peers = [];
  const effects = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => (name === 'webServer' ? { protocol } : undefined),
    connection: {
      createPeer: (options) => {
        const listeners = [];
        const peer = {
          id: `peer-${peers.length + 1}`,
          options,
          disposed: 0,
          signal: { aborted: false, addEventListener: (name, fn) => listeners.push({ name, fn }) },
          dispose() { this.disposed += 1; this.signal.aborted = true; return Promise.resolve() },
          abort() { this.signal.aborted = true; for (const l of listeners) l.fn() },
        };
        peers.push(peer);
        return peer;
      },
      authentication: withAuth ? { register: (provider) => providers.push(provider) } : undefined,
      ...(withBrowserAuth ? { browserAuth: { launchToken: 'random-launch-token' } } : {}),
    },
    on: (name, handler, options) => {
      handlers.set(name, { handler, options });
      return () => handlers.delete(name);
    },
    effect: (fn) => { effects.push(fn); },
  };
  return { ctx, handlers, providers, peers, effects };
}

function mockSocket() {
  const listeners = [];
  return {
    destroyed: false,
    once(name, fn) { listeners.push({ name, fn }); },
    close() { this.destroyed = true; for (const l of listeners) l.fn(); },
  };
}

function mockResponse() {
  return {
    status: 0,
    headers: {},
    ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end() { this.ended = true; },
  };
}

async function runHandler(handlers, request) {
  const entry = handlers.get('webserver/request');
  assert.ok(entry, 'webserver/request handler registered');
  assert.equal(entry.options?.prepend, true, 'handler must be prepended');
  const res = mockResponse();
  let nextCalled = false;
  await entry.handler(request, res, async () => { nextCalled = true; });
  return { res, nextCalled };
}

/**
 * Mint the plugin's cookie without awaiting. The index handler has no `await`
 * on the exchange path, so the response is complete when the call returns.
 */
function runHandlerSync(handlers) {
  const entry = handlers.get('webserver/request');
  assert.ok(entry, 'webserver/request handler registered');
  const res = mockResponse();
  void entry.handler(
    { url: `/?token=${TOKEN}`, method: 'GET', headers: { host: '127.0.0.1:3080' } },
    res, async () => {},
  );
  return { res };
}

/** The `name=value` pair of a freshly minted cookie. */
function cookieFor(handlers) {
  return runHandlerSync(handlers).res.headers['set-cookie'].split(';')[0];
}

describe('dsh-static-token (DSH 0.4.0-rc.1)', () => {
  it('registers an authentication provider and prepends the index handler', () => {
    const { ctx, handlers, providers } = makeCtx();
    apply(ctx, { token: TOKEN });
    assert.equal(providers.length, 1);
    assert.ok(handlers.has('webserver/request'));
  });

  it('mints a cookie and redirects for the static token', async () => {
    const { ctx, handlers } = makeCtx();
    apply(ctx, { token: TOKEN });
    const { res, nextCalled } = await runHandler(handlers, {
      url: `/?token=${TOKEN}`, method: 'GET', headers: { host: '127.0.0.1:3080' },
    });
    assert.equal(nextCalled, false);
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, './');
    assert.match(res.headers['set-cookie'], /^dsh-static-[A-Za-z0-9_-]+=v1\./);
    assert.match(res.headers['set-cookie'], /HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(res.headers['set-cookie'], /; Secure/);
  });

  it('falls through for a wrong token and for no token', async () => {
    const { ctx, handlers } = makeCtx();
    apply(ctx, { token: TOKEN });
    for (const url of [`/?token=${WRONG}`, '/', '/?token=a&token=b']) {
      const { res, nextCalled } = await runHandler(handlers, {
        url, method: 'GET', headers: { host: '127.0.0.1:3080' },
      });
      assert.equal(nextCalled, true, url);
      assert.equal(res.status, 0, url);
    }
  });

  it('provider admits ?token= and the minted cookie, rejects others', async () => {
    const { ctx, handlers, providers } = makeCtx();
    apply(ctx, { token: TOKEN });
    const { res } = await runHandler(handlers, {
      url: `/?token=${TOKEN}`, method: 'GET', headers: { host: '127.0.0.1:3080' },
    });
    const cookie = res.headers['set-cookie'].split(';')[0];
    const [name, value] = cookie.split('=');
    assert.ok(providers[0].authenticate({
      url: '/api/anything', method: 'GET', headers: { host: '127.0.0.1:3080' },
    }) === undefined, 'no credential rejected');
    assert.ok(providers[0].authenticate({
      url: `/api/anything?token=${TOKEN}`, method: 'GET', headers: { host: '127.0.0.1:3080' },
    }), 'query token admitted');
    assert.ok(providers[0].authenticate({
      url: '/api/anything', method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie: `${name}=${value}` },
    }), 'minted cookie admitted');
    assert.equal(providers[0].authenticate({
      url: '/api/anything', method: 'GET',
      headers: { host: 'other.example:3080', cookie: `${name}=${value}` },
    }), undefined, 'cookie bound to its authority');
    assert.equal(providers[0].authenticate({
      url: `/api/anything?token=${WRONG}`, method: 'GET', headers: { host: '127.0.0.1:3080' },
    }), undefined, 'wrong token rejected');
    assert.equal(providers[0].authenticate({
      url: `/api/anything?token=${TOKEN}`, method: 'POST', headers: { host: '127.0.0.1:3080' },
    }), undefined, 'non-GET rejected');
  });

  it('prefers DSH_WEB_TOKEN over config and validates length', () => {
    process.env.DSH_WEB_TOKEN = 'env-static-token-0123456789abcdef';
    try {
      const { ctx, providers } = makeCtx();
      apply(ctx, { token: 'short' });
      assert.equal(providers.length, 1);
      assert.ok(providers[0].authenticate({
        url: '/api/x?token=env-static-token-0123456789abcdef', method: 'GET', headers: { host: '127.0.0.1:3080' },
      }));
    } finally {
      delete process.env.DSH_WEB_TOKEN;
    }
    const { ctx } = makeCtx();
    assert.throws(() => apply(ctx, { token: 'short' }), /at least 16/);
  });

  it('is a no-op without a token, and sets legacy browserAuth when present', () => {
    const { ctx, providers, handlers } = makeCtx({ withBrowserAuth: true });
    apply(ctx, {});
    assert.equal(providers.length, 0);
    assert.equal(handlers.size, 0);
    assert.equal(ctx.connection.browserAuth.launchToken, 'random-launch-token');
    const legacy = makeCtx({ withBrowserAuth: true });
    apply(legacy.ctx, { token: TOKEN });
    assert.equal(legacy.ctx.connection.browserAuth.launchToken, TOKEN);
  });

  it('reuses one Peer per credential and disposes it when its carriers close', () => {
    const { ctx, handlers, providers, peers, effects } = makeCtx();
    apply(ctx, { token: TOKEN });
    const { res } = runHandlerSync(handlers);
    const cookie = res.headers['set-cookie'].split(';')[0];
    const socketA = mockSocket();
    const socketB = mockSocket();
    const first = providers[0].authenticate({
      url: '/api/one', method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie }, socket: socketA,
    });
    const second = providers[0].authenticate({
      url: '/api/two', method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie }, socket: socketA,
    });
    assert.equal(first, second, 'same carrier reuses the Peer');
    assert.equal(peers.length, 1, 'no second Peer minted');
    const third = providers[0].authenticate({
      url: '/api/three', method: 'GET',
      headers: { host: '127.0.0.1:3080', cookie }, socket: socketB,
    });
    assert.equal(third, first, 'concurrent carrier shares the credential Peer');
    assert.equal(peers.length, 1);
    socketA.close();
    assert.equal(first.disposed, 0, 'still held by the second carrier');
    socketB.close();
    assert.equal(first.disposed, 1, 'disposed when the last carrier closes');
    assert.equal(effects.length, 1, 'lifetime cleanup registered');
  });

  it('drops an aborted Peer instead of handing it out again', () => {
    const { ctx, handlers, providers, peers } = makeCtx();
    apply(ctx, { token: TOKEN });
    const socket = mockSocket();
    const request = { url: '/api/x', method: 'GET', headers: { host: '127.0.0.1:3080', cookie: cookieFor(handlers) }, socket };
    const first = providers[0].authenticate(request);
    assert.ok(first);
    first.abort();
    const second = providers[0].authenticate(request);
    assert.notEqual(second, first, 'aborted Peer is replaced');
    assert.equal(peers.length, 2);
  });

  it('disposes outstanding Peers when the plugin unloads', () => {
    const { ctx, handlers, providers, peers, effects } = makeCtx();
    apply(ctx, { token: TOKEN });
    const socket = mockSocket();
    const peer = providers[0].authenticate({
      url: '/api/x', method: 'GET', headers: { host: '127.0.0.1:3080', cookie: cookieFor(handlers) }, socket,
    });
    assert.ok(peer);
    // ctx.effect(fn) keeps `fn`; invoking it yields the disposer cordis runs on unload.
    const dispose = effects[0]();
    dispose();
    assert.equal(peer.disposed, 1, 'unload disposes live Peers');
  });
});
