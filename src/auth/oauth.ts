/**
 * OAuth 2.1 for the hosted MCP server, following the MCP authorization spec:
 *
 *   - MCPortal is the protected resource (RFC 9728 metadata at
 *     /.well-known/oauth-protected-resource) and also runs a small
 *     authorization server (RFC 8414 metadata at /.well-known/oauth-authorization-server).
 *   - Clients register dynamically (RFC 7591) or identify themselves with a
 *     Client ID Metadata Document (an https client_id URL).
 *   - Authorization code + PKCE (S256 only), tokens bound to the resource
 *     (RFC 8707), rotating single-use refresh tokens with reuse detection.
 *   - Users sign in with GitHub, after MCPortal's own consent screen, which
 *     names the client and its redirect host.
 *
 * Consent is bound to the browser that loaded it (a SameSite cookie checked on
 * the POST and again on the GitHub callback) and the POST must be same-origin,
 * so an attacker can't pre-fetch a consent transaction and make a victim's
 * browser approve it. Before consent, errors render a page and never redirect.
 *
 * The GitHub token is used once to learn who the user is and then discarded.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppError, errorCode, errorStack, type ErrorCode } from '../lib/errors.ts';
import { safeEqual, secretToken, sha256Url } from '../lib/ids.ts';
import { processLogger } from '../lib/log.ts';
import { RateLimiter, type RateLimiterFactory, type RateLimitStore } from '../lib/rate-limit.ts';
import { MemoryPendingAuthStore, type OAuthTxn, type PendingAuthStore } from './pending.ts';
import { cookies, escapeHtml, readBody, redirect, sendHtml, sendJson } from '../lib/web.ts';
import { handshake, page } from '../page.ts';
import { clean } from '../lib/text.ts';
import type { Fetcher } from '../types.ts';
import { Accounts, makeBootstrap, memoryPersistence } from '../accounts.ts';
import { githubAuthorizeUrl, githubIdentity, type GithubApp, type GithubIdentity } from './github.ts';
import { CLIENT_LIMITS, type AuthStore, type Identity, type TokenRecord } from './store.ts';

export const SCOPE = 'mcportal';
const TXN_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_TXNS = 2000;
const MAX_CIMD = 200;
const CIMD_MAX_REDIRECT_URIS = 20;
const TOKEN_HEADERS = { 'cache-control': 'no-store', pragma: 'no-cache' };

export interface OAuthConfig {
  publicUrl: string;
  github: GithubApp;
  /** GitHub logins (lowercase) or numeric ids allowed to sign in. Empty means anyone. */
  allowedGithubUsers: string[];
  /** Trust the last X-Forwarded-For hop for per-IP limits (true behind Railway's proxy). */
  trustProxy?: boolean;
}

interface ClientInfo {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

/** RFC 6749 error codes, and the AppError code each one is. */
const OAUTH_CODES: Record<string, ErrorCode> = {
  access_denied: 'forbidden',
  slow_down: 'rate_limited',
  invalid_target: 'not_found',
  server_error: 'internal',
};

/** An OAuth endpoint's refusal: `error` is the RFC 6749 code the client sees, with its HTTP status. */
export class OAuthError extends AppError {
  override name = 'OAuthError';
  readonly error: string;
  readonly status: number;

  constructor(error: string, description: string, status = 400) {
    super(OAUTH_CODES[error] ?? 'invalid_argument', description);
    this.error = error;
    this.status = status;
  }
}

export function isAllowedRedirectUri(value: string): boolean {
  if (typeof value !== 'string' || value.length > CLIENT_LIMITS.uriLength) return false;
  try {
    const url = new URL(value);
    if (url.hash || url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    // Native / CLI clients use loopback redirects (RFC 8252).
    return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Does a request-time redirect_uri match a registered one? Exact match, except that a
 * loopback redirect may use any port (RFC 8252 §7.3): native clients such as Codex
 * register `http://127.0.0.1/callback` and listen on whatever port the OS hands them.
 */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    if (a.protocol !== 'http:' || b.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(a.hostname)) return false;
    a.port = '';
    b.port = '';
    return a.href === b.href && !b.username && !b.password && !b.hash;
  } catch {
    return false;
  }
}

function setLimited<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

/** A token or registration request body: url-encoded, or JSON with every value as a string. */
async function readForm(req: IncomingMessage, limit = 32 * 1024): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = (await readBody(req, limit)).toString('utf8');
  } catch (error) {
    throw errorCode(error) === 'limit_exceeded' ? new OAuthError('invalid_request', 'Request body too large', 413) : error;
  }
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    } catch {
      throw new OAuthError('invalid_request', 'Body is not valid JSON');
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

/** Called with the GitHub identity (or an error) when a page sign-in completes; must send the response. */
export type PageSignInHandler = (who: { githubId: number; login: string } | { error: string }, res: ServerResponse, clearCookie: Record<string, string>) => Promise<void>;

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version', 'access-control-allow-methods': 'GET, POST, OPTIONS' };

export class OAuthServer {
  private config: OAuthConfig;
  private store: AuthStore;
  private accounts: Accounts;
  private fetcher: Fetcher;
  private now: () => number;
  private pending: PendingAuthStore;
  /** Sign-ins started by server pages (e.g. /admin), keyed by GitHub state. */
  private pageSignIns = new Map<string, { browser: string; expiresAt: number; done: PageSignInHandler }>();
  private cimdCache = new Map<string, { info: ClientInfo; expiresAt: number }>();
  private limits: { register: RateLimitStore; registerGlobal: RateLimitStore; authorize: RateLimitStore; token: RateLimitStore };

  constructor(
    config: OAuthConfig,
    store: AuthStore,
    fetcher: Fetcher,
    now: () => number = Date.now,
    accounts?: Accounts,
    runtime?: { pending?: PendingAuthStore | undefined; rateLimiterFactory?: RateLimiterFactory | undefined },
  ) {
    this.config = config;
    this.store = store;
    this.fetcher = fetcher;
    this.now = now;
    this.pending = runtime?.pending ?? new MemoryPendingAuthStore();
    // Without an accounts store, the allowlist alone decides (empty = anyone), as before accounts existed.
    this.accounts = accounts ?? new Accounts(memoryPersistence(), makeBootstrap([], config.allowedGithubUsers), now);
    const makeLimit: RateLimiterFactory = runtime?.rateLimiterFactory ?? ((_name, limit, windowMs) => new RateLimiter(limit, windowMs, now));
    this.limits = {
      register: makeLimit('oauth:register', 10, 60 * 60 * 1000),
      registerGlobal: makeLimit('oauth:register-global', 200, 60 * 60 * 1000),
      authorize: makeLimit('oauth:authorize', 60, 10 * 60 * 1000),
      token: makeLimit('oauth:token', 120, 10 * 60 * 1000),
    };
  }

  get resource(): string {
    return `${this.config.publicUrl}/mcp`;
  }

  get resourceMetadataUrl(): string {
    return `${this.config.publicUrl}/.well-known/oauth-protected-resource`;
  }

  private get secure(): boolean {
    return this.config.publicUrl.startsWith('https://');
  }

  private get cookieName(): string {
    return this.secure ? '__Host-mcportal_signin' : 'mcportal_signin';
  }

  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.config.publicUrl],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'MCPortal',
      resource_documentation: `${this.config.publicUrl}/`,
      resource_policy_uri: `${this.config.publicUrl}/privacy`,
      resource_tos_uri: `${this.config.publicUrl}/terms`,
    };
  }

  authorizationServerMetadata() {
    const base = this.config.publicUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      revocation_endpoint: `${base}/oauth/revoke`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** Is this GitHub identity (still) let in? Checked on every request, on token exchange and on refresh. */
  isAllowed(identity: Pick<Identity, 'githubId' | 'login'>): boolean {
    return this.accounts.isActive({ githubId: identity.githubId, login: identity.login });
  }

  /** Sign a user out everywhere (account deletion). */
  /** Retention: drop expired tokens, pending sign-ins, rate limits and idle clients. */
  async pruneStored(): Promise<void> {
    await this.store.prune();
    await this.pending.prune(this.now());
    await this.limits.register.prune?.();
  }

  revokeUser(userId: string): Promise<number> {
    return this.store.revokeUser(userId);
  }

  /** Access-token check for /mcp. Returns the user id or undefined. */
  async authenticate(token: string): Promise<string | undefined> {
    const record = await this.store.verifyAccess(token, this.resource);
    return record && this.isAllowed(record) ? record.userId : undefined;
  }

  private clientIp(req: IncomingMessage): string {
    if (this.config.trustProxy) {
      const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1]!;
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  private canonicalResource(value: string | undefined): string {
    if (!value) return this.resource;
    const normalized = value.replace(/\/+$/, '');
    if (normalized === this.resource || normalized === this.config.publicUrl) return this.resource;
    throw new OAuthError('invalid_target', 'Unknown resource');
  }

  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.pageSignIns) if (v.expiresAt <= now) this.pageSignIns.delete(k);
    for (const [k, v] of this.cimdCache) if (v.expiresAt <= now) this.cimdCache.delete(k);
  }

  /** Resolve a client from registration or from a Client ID Metadata Document. */
  private async resolveClient(clientId: string): Promise<ClientInfo> {
    if (/^https:\/\//i.test(clientId)) {
      if (clientId.length > CLIENT_LIMITS.uriLength) throw new OAuthError('invalid_client', 'client_id is too long');
      const hit = this.cimdCache.get(clientId);
      if (hit && hit.expiresAt > this.now()) return hit.info;
      let doc: Record<string, unknown>;
      try {
        // No redirects: the document must be served at exactly the client_id URL.
        const res = await this.fetcher(clientId, { maxBytes: 64 * 1024, maxRedirects: 0, headers: { accept: 'application/json' }, timeoutMs: 5000 });
        if (res.status !== 200 || !/json/i.test(res.contentType)) throw new Error('not a JSON document');
        doc = JSON.parse(res.text) as Record<string, unknown>;
      } catch {
        throw new OAuthError('invalid_client', 'Could not load the client metadata document');
      }
      if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) throw new OAuthError('invalid_client', 'Client metadata document is invalid');
      const redirectUris = doc.redirect_uris.filter((u): u is string => typeof u === 'string' && isAllowedRedirectUri(u)).slice(0, CIMD_MAX_REDIRECT_URIS);
      const info = { clientId, clientName: clean(doc.client_name, 80) || new URL(clientId).host, redirectUris };
      setLimited(this.cimdCache, clientId, { info, expiresAt: this.now() + 10 * 60 * 1000 }, MAX_CIMD);
      return info;
    }
    const record = await this.store.getClient(clientId);
    if (!record) throw new OAuthError('invalid_client', 'Unknown client');
    return { clientId, clientName: clean(record.client_name, 80) || 'An MCP client', redirectUris: record.redirect_uris };
  }

  /** Returns true if the request was an OAuth route and has been answered. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const route = url.pathname;
    const isOAuthRoute =
      route.startsWith('/.well-known/oauth-protected-resource') || route === '/.well-known/oauth-authorization-server' || route.startsWith('/oauth/');
    if (!isOAuthRoute) return false;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return true;
    }
    this.prune();
    try {
      if (route.startsWith('/.well-known/oauth-protected-resource')) return sendJson(res, 200, this.protectedResourceMetadata(), CORS), true;
      if (route === '/.well-known/oauth-authorization-server') return sendJson(res, 200, this.authorizationServerMetadata(), CORS), true;
      if (route === '/oauth/register' && req.method === 'POST') return await this.register(req, res), true;
      if (route === '/oauth/authorize' && req.method === 'GET') return await this.authorizeStart(req, res, url), true;
      if (route === '/oauth/authorize' && req.method === 'POST') return await this.authorizeDecision(req, res), true;
      if (route === '/oauth/callback' && req.method === 'GET') return await this.githubCallback(req, res, url), true;
      if (route === '/oauth/token' && req.method === 'POST') return await this.token(req, res), true;
      if (route === '/oauth/revoke' && req.method === 'POST') return await this.revoke(req, res), true;
      sendJson(res, 404, { error: 'not_found' });
      return true;
    } catch (error) {
      const e = error instanceof OAuthError ? error : new OAuthError('server_error', 'Unexpected error', 500);
      if (!(error instanceof OAuthError)) processLogger().error('oauth.crashed', { route, error: errorStack(error) });
      if (route === '/oauth/authorize' || route === '/oauth/callback') {
        sendHtml(res, e.status, page('Sign-in problem', `<h1>Sign-in problem</h1><p>${escapeHtml(e.message)}</p>`, { door: 'shut', kicker: 'Signal lost' }));
      } else {
        sendJson(res, e.status, { error: e.error, error_description: e.message }, route === '/oauth/token' || route === '/oauth/register' ? CORS : {});
      }
      return true;
    }
  }

  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!(await this.limits.register.take(this.clientIp(req))) || !(await this.limits.registerGlobal.take('*'))) {
      throw new OAuthError('slow_down', 'Too many registrations, try again later', 429);
    }
    const body = await readForm(req);
    let redirectUris: unknown;
    try {
      redirectUris = JSON.parse(body.redirect_uris ?? '[]');
    } catch {
      redirectUris = undefined;
    }
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > CLIENT_LIMITS.redirectUris ||
      !redirectUris.every((u) => typeof u === 'string' && isAllowedRedirectUri(u))
    ) {
      throw new OAuthError('invalid_redirect_uri', `redirect_uris must be 1-${CLIENT_LIMITS.redirectUris} https (or loopback http) URLs without fragments`);
    }
    const method = body.token_endpoint_auth_method;
    if (method && method !== 'none') throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    const record = await this.store.registerClient({ client_name: clean(body.client_name, 80) || undefined, redirect_uris: redirectUris as string[] });
    sendJson(
      res,
      201,
      {
        client_id: record.client_id,
        client_id_issued_at: record.created_at,
        client_name: record.client_name,
        redirect_uris: record.redirect_uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      CORS,
    );
  }

  /** Validate the request and show MCPortal's consent screen. Errors here never redirect. */
  private async authorizeStart(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!(await this.limits.authorize.take(this.clientIp(req)))) throw new OAuthError('slow_down', 'Too many sign-in attempts, try again in a few minutes', 429);
    const q = url.searchParams;
    const client = await this.resolveClient(q.get('client_id') ?? '');
    const redirectUri = q.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : '');
    if (!client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri))) throw new OAuthError('invalid_request', 'redirect_uri is not registered for this client');
    if (q.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported');
    const challenge = q.get('code_challenge') ?? '';
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const resource = this.canonicalResource(q.get('resource') ?? undefined);
    const state = q.get('state') ?? undefined;
    if (state && state.length > 512) throw new OAuthError('invalid_request', 'state is too long');

    const txnId = secretToken(24);
    const browserSecret = secretToken(24);
    await this.pending.putTxn(txnId, {
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      ...(state !== undefined ? { state } : {}),
      codeChallenge: challenge,
      resource,
      browserKey: sha256Url(browserSecret),
      decided: false,
      expiresAt: this.now() + TXN_TTL_MS,
    });
    const cookie = `${this.cookieName}=${browserSecret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TXN_TTL_MS / 1000}${this.secure ? '; Secure' : ''}`;
    const redirectHost = new URL(redirectUri).host;
    sendHtml(
      res,
      200,
      page(
        'Connect to MCPortal',
        `<h1>Connect to MCPortal?</h1>
${handshake(client.clientName)}
<p><strong>${escapeHtml(client.clientName)}</strong> wants to open and change your MCPortal room.</p>
<p class="muted">After you approve, you'll sign in with GitHub, then be sent back to <code>${escapeHtml(redirectHost)}</code>. Only continue if you started this from that app.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="txn" value="${txnId}">
<button class="primary" name="decision" value="approve" type="submit">Continue with GitHub</button>
<button name="decision" value="deny" type="submit">Cancel</button>
</form>
<p class="muted">By continuing, you agree to MCPortal's <a href="/terms">terms</a> and confirm you're at least 13. See the <a href="/privacy">privacy policy</a> for what's kept.</p>`,
        { door: 'open' },
      ),
      { 'set-cookie': cookie },
    );
  }

  /** The consent POST must come from our own page, in the same browser that loaded it. */
  private assertSameBrowser(req: IncomingMessage, txn: OAuthTxn, checkOrigin: boolean): void {
    if (checkOrigin) {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') throw new OAuthError('access_denied', 'Cross-site request refused', 403);
      const origin = req.headers.origin;
      if (origin && origin !== new URL(this.config.publicUrl).origin) throw new OAuthError('access_denied', 'Cross-site request refused', 403);
    }
    const secret = cookies(req)[this.cookieName] ?? '';
    if (!secret || !safeEqual(sha256Url(secret), txn.browserKey)) {
      throw new OAuthError('access_denied', 'This sign-in was started in a different browser. Start again from your app.', 403);
    }
  }

  private async authorizeDecision(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readForm(req);
    const txnId = body.txn ?? '';
    const existing = await this.pending.getTxn(txnId, this.now());
    if (!existing || existing.decided) throw new OAuthError('invalid_request', 'This sign-in link has expired. Start again from your app.');
    this.assertSameBrowser(req, existing, true);
    const txn = await this.pending.claimTxnDecision(txnId, this.now());
    if (!txn) throw new OAuthError('invalid_request', 'This sign-in link has expired. Start again from your app.');
    if (body.decision !== 'approve') {
      await this.pending.deleteTxn(txnId);
      const target = new URL(txn.redirectUri);
      target.searchParams.set('error', 'access_denied');
      target.searchParams.set('error_description', 'You cancelled the MCPortal consent screen. Start again and choose Continue with GitHub to connect this computer.');
      if (txn.state) target.searchParams.set('state', txn.state);
      target.searchParams.set('iss', this.config.publicUrl);
      return redirect(res, target.href);
    }
    const ghState = secretToken(24);
    await this.pending.putGithubState(ghState, txnId, txn.expiresAt);
    redirect(res, githubAuthorizeUrl(this.config.github, `${this.config.publicUrl}/oauth/callback`, ghState, { allowSignup: true }));
  }

  /**
   * Sign in with GitHub for one of the server's own pages (not an MCP client).
   * The GitHub state is bound to this browser with a short-lived cookie, so a
   * callback started in someone else's browser is refused (login CSRF).
   */
  beginPageSignIn(req: IncomingMessage, res: ServerResponse, done: PageSignInHandler): void {
    if (!this.config.github) return sendHtml(res, 404, page('Not available', '<p>GitHub sign-in is not configured.</p>'));
    if (!this.limits.authorize.take(this.clientIp(req))) return sendHtml(res, 429, page('Slow down', '<p>Too many sign-in attempts. Try again in a few minutes.</p>', { door: 'shut', kicker: 'Ion storm' }));
    const now = this.now();
    for (const [k, v] of this.pageSignIns) if (v.expiresAt <= now) this.pageSignIns.delete(k);
    const ghState = `pg_${secretToken(24)}`;
    const browser = secretToken(24);
    setLimited(this.pageSignIns, ghState, { browser: sha256Url(browser), expiresAt: now + TXN_TTL_MS, done }, MAX_TXNS);
    redirect(res, githubAuthorizeUrl(this.config.github, `${this.config.publicUrl}/oauth/callback`, ghState), { 'set-cookie': `${this.pageCookieName}=${browser}; Path=/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=${TXN_TTL_MS / 1000}${this.secure ? '; Secure' : ''}` });
  }

  private get pageCookieName(): string {
    return this.secure ? '__Secure-mcportal_page' : 'mcportal_page';
  }

  private async pageCallback(req: IncomingMessage, res: ServerResponse, url: URL, ghState: string): Promise<void> {
    const pending = this.pageSignIns.get(ghState);
    this.pageSignIns.delete(ghState);
    const browser = cookies(req)[this.pageCookieName] ?? '';
    const clear = { 'set-cookie': `${this.pageCookieName}=; Path=/oauth/callback; HttpOnly; SameSite=Lax; Max-Age=0${this.secure ? '; Secure' : ''}` };
    if (!pending || pending.expiresAt <= this.now() || !browser || !safeEqual(sha256Url(browser), pending.browser)) {
      return sendHtml(res, 400, page('Sign-in expired', '<p>This sign-in link expired or was started in another browser. Start again.</p>', { door: 'shut', kicker: 'This door has closed' }), clear);
    }
    const ghCode = url.searchParams.get('code');
    const who = ghCode ? await this.githubIdentity(ghCode) : { error: 'GitHub sign-in was cancelled' };
    await pending.done(who, res, clear);
  }

  private async githubCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const ghState = url.searchParams.get('state') ?? '';
    if (ghState.startsWith('pg_')) return this.pageCallback(req, res, url, ghState);
    const txnId = await this.pending.consumeGithubState(ghState, this.now());
    const txn = txnId ? await this.pending.consumeTxn(txnId, this.now()) : undefined;
    if (!txn || !txnId) throw new OAuthError('invalid_request', 'This sign-in link has expired. Start again from your app.');
    this.assertSameBrowser(req, txn, false);
    const clearCookie = { 'set-cookie': `${this.cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${this.secure ? '; Secure' : ''}` };
    const toClient = (params: Record<string, string>) => {
      const target = new URL(txn.redirectUri);
      for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
      if (txn.state) target.searchParams.set('state', txn.state);
      target.searchParams.set('iss', this.config.publicUrl);
      redirect(res, target.href, clearCookie);
    };
    const ghCode = url.searchParams.get('code');
    if (!ghCode) return toClient({ error: 'access_denied', error_description: url.searchParams.get('error') === 'access_denied'
      ? 'GitHub authorization was declined or cancelled. Start again and approve access with your intended GitHub account.'
      : 'GitHub returned without an authorization code. Start sign-in again; if it keeps failing, contact the server owner.' });
    const who = await this.githubIdentity(ghCode);
    if ('error' in who) return toClient({ error: 'access_denied', error_description: who.error });
    const user = { id: who.githubId, login: who.login };
    const identity: Identity = { userId: `github-${user.id}`, githubId: user.id, login: user.login };
    const admission = await this.accounts.admit({ githubId: user.id, login: user.login });
    if (!admission.ok) {
      const who = `GitHub signed you in as @${clean(user.login, 39)}.`;
      const why = admission.reason === 'suspended'
        ? `${who} This MCPortal account is suspended. Contact the server owner to restore access.`
        : `${who} This MCPortal server is invite-only. Use your invited GitHub account or ask its owner for an invite.`;
      return toClient({ error: 'access_denied', error_description: why });
    }
    const code = secretToken(32);
    await this.pending.putCode(code, {
      ...identity,
      clientId: txn.clientId,
      redirectUri: txn.redirectUri,
      codeChallenge: txn.codeChallenge,
      resource: txn.resource,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    toClient({ code });
  }

  /** The GitHub identity behind a sign-in code, or why there isn't one. */
  private async githubIdentity(ghCode: string): Promise<GithubIdentity | { error: string }> {
    if (!this.config.github) return { error: 'GitHub sign-in is not configured' };
    return githubIdentity(this.fetcher, this.config.github, ghCode, `${this.config.publicUrl}/oauth/callback`);
  }

  /**
   * Token revocation (RFC 7009), for public clients: the token's whole grant goes, if
   * it was issued to client_id. Always 200, so it can't be used to test tokens.
   */
  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!(await this.limits.token.take(this.clientIp(req)))) throw new OAuthError('slow_down', 'Too many token requests', 429);
    const body = await readForm(req);
    if (body.token && body.client_id) await this.store.revokeToken(body.token, body.client_id);
    sendJson(res, 200, {}, CORS);
  }

  /** The user's signed-in apps and devices (the account page). */
  grantsOf(userId: string): ReturnType<AuthStore['grantsOf']> {
    return this.store.grantsOf(userId);
  }

  revokeGrantOf(userId: string, grantId: string): Promise<boolean> {
    return this.store.revokeGrantOf(userId, grantId);
  }

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!(await this.limits.token.take(this.clientIp(req)))) throw new OAuthError('slow_down', 'Too many token requests', 429);
    const body = await readForm(req);
    const clientId = body.client_id ?? '';
    if (body.grant_type === 'authorization_code') {
      const code = await this.pending.consumeCode(body.code ?? '', this.now());
      if (!code) throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
      if (code.clientId !== clientId) throw new OAuthError('invalid_grant', 'Code was issued to a different client');
      if (code.redirectUri !== (body.redirect_uri ?? '')) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
      const verifier = body.code_verifier ?? '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(sha256Url(verifier), code.codeChallenge)) {
        throw new OAuthError('invalid_grant', 'PKCE verification failed');
      }
      if (body.resource && this.canonicalResource(body.resource) !== code.resource) throw new OAuthError('invalid_target', 'resource does not match');
      if (!this.isAllowed(code)) throw new OAuthError('invalid_grant', 'This MCPortal server is private');
      if (!/^https:\/\//i.test(clientId)) await this.store.touchClient(clientId);
      const identity: Identity = { userId: code.userId, githubId: code.githubId, login: code.login };
      return sendJson(res, 200, await this.store.issueTokens(identity, clientId, code.resource, SCOPE), { ...CORS, ...TOKEN_HEADERS });
    }
    if (body.grant_type === 'refresh_token') {
      const tokens = await this.store.rotateRefresh(body.refresh_token ?? '', clientId, (r: TokenRecord) => this.isAllowed(r));
      if (!tokens) throw new OAuthError('invalid_grant', 'Refresh token is invalid or expired');
      return sendJson(res, 200, tokens, { ...CORS, ...TOKEN_HEADERS });
    }
    throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
  }
}
