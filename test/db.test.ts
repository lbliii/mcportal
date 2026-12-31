/**
 * Postgres storage tests. Run with TEST_DATABASE_URL set (skipped otherwise);
 * each run uses its own schema and drops it afterwards.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { AuthStore } from '../src/auth/store.ts';
import { connect, ensureSchema, importFiles, PgProfileStore, pgAuthPersistence, type Queryable } from '../src/db.ts';
import { defaultProfile, validateProfile } from '../src/profile.ts';
import { DocumentCollectionStore } from '../src/collections.ts';

const URL = process.env.TEST_DATABASE_URL;
const schema = `mcportal_test_${process.pid}_${Date.now()}`;
let admin: Queryable;
let db: Queryable;

before(async () => {
  if (!URL) return;
  admin = await connect(URL);
  await admin.query(`CREATE SCHEMA ${schema}`);
  db = await connect(URL, { searchPath: schema });
  await ensureSchema(db);
});

after(async () => {
  if (!URL) return;
  await db.end?.();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end?.();
});

const skip = !URL && 'set TEST_DATABASE_URL to run Postgres tests';

test('pg collections: restart, concurrent edits across instances, caller isolation and deletion', { skip }, async () => {
  const first = new DocumentCollectionStore(pgAuthPersistence(db, 'collections'));
  const second = new DocumentCollectionStore(pgAuthPersistence(db, 'collections'));
  const c = (await first.change('desk-owner', { action: 'create', title: 'A real desk' }))!;
  await Promise.all([
    first.change('desk-owner', { action: 'add', id: c.id, entries: [{ ref: 'url:https://example.com/one', title: 'One' }] }),
    second.change('desk-owner', { action: 'add', id: c.id, entries: [{ ref: 'url:https://example.com/two', title: 'Two' }] }),
  ]);
  assert.equal((await new DocumentCollectionStore(pgAuthPersistence(db, 'collections')).get('desk-owner', c.id))!.entries.length, 2);
  assert.equal(await second.get('other-owner', c.id), undefined);
  await assert.rejects(second.change('other-owner', { action: 'delete', id: c.id }), { code: 'not_found' });
  await second.deleteAll('desk-owner');
  assert.deepEqual(await first.list('desk-owner'), []);
});

test('pg profiles: default for new users, round-trip, rev increments, schema is idempotent', { skip }, async () => {
  await ensureSchema(db);   // second run is a no-op
  const store = new PgProfileStore(db);
  assert.deepEqual((await store.get('nobody')).columns, defaultProfile().columns);
  assert.equal((await store.versioned('nobody')).rev, 0);

  const p = validateProfile({ ...defaultProfile(), name: 'Mine', onboarded: true, saved: [{ url: 'https://example.com/a', title: 'A' }] });
  await store.put('u1', p);
  assert.equal((await store.versioned('u1')).rev, 1);
  const back = await store.get('u1');
  assert.equal(back.name, 'Mine');
  assert.equal(back.saved[0]!.url, 'https://example.com/a');
  assert.equal(back.onboarded, true);

  await store.put('u1', { ...back, layout: 'shelves' });
  assert.equal((await store.versioned('u1')).rev, 2);
  assert.equal((await store.get('u1')).layout, 'shelves');
});

test('pg profiles: concurrent writes all land, last one wins, rev counts every write', { skip }, async () => {
  const store = new PgProfileStore(db);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.put('busy', { ...defaultProfile(), name: `v${i}` })));
  assert.equal((await store.versioned('busy')).rev, 20);
  assert.match((await store.get('busy')).name, /^v\d+$/);
});

test('pg profiles: concurrent updates from two instances all land (per-user lock)', { skip }, async () => {
  const a = new PgProfileStore(db);
  const b = new PgProfileStore(db);
  const urls = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`);
  await Promise.all(urls.map((url, i) => (i % 2 ? a : b).update('racy', (p) => {
    const profile = validateProfile({ ...p, saved: [{ url, title: url }, ...p.saved] });
    return { profile, result: undefined };
  })));
  assert.deepEqual((await a.get('racy')).saved.map((s) => s.url).sort(), urls);
  assert.equal((await a.versioned('racy')).rev, urls.length, 'one revision per change, none lost');
  // A change that decides not to write leaves the row alone.
  assert.equal(await a.update('racy', () => ({ result: 'kept' })), 'kept');
  assert.equal((await a.versioned('racy')).rev, urls.length);
});

test('pg documents: two instances share OAuth and accounts without losing or missing changes', { skip }, async () => {
  const { Accounts, makeBootstrap } = await import('../src/accounts.ts');
  let now = Date.parse('2026-10-01T00:00:00Z');
  const clock = () => now;
  const [a, b] = [new AuthStore(pgAuthPersistence(db, 'auth-multi'), clock), new AuthStore(pgAuthPersistence(db, 'auth-multi'), clock)];
  const client = await a.registerClient({ redirect_uris: ['https://app.example/cb'] });
  assert.ok(await b.getClient(client.client_id), 'a client registered on one instance is found on the other at once');
  const who = { userId: 'multi', login: 'multi' };
  const issued = await a.issueTokens(who as never, client.client_id, 'https://mcp.example/mcp', 'mcportal');
  assert.ok(await b.verifyAccess(issued.access_token, 'https://mcp.example/mcp'), 'so is a token');
  await a.revokeUser('multi');
  now += 5_000;
  assert.equal(await b.verifyAccess(issued.access_token, 'https://mcp.example/mcp'), undefined, 'a revocation reaches the other instance within its cache age');

  const [x, y] = [new Accounts(pgAuthPersistence(db, 'accounts-multi'), makeBootstrap([], [])), new Accounts(pgAuthPersistence(db, 'accounts-multi'), makeBootstrap([], []))];
  await Promise.all(['ann', 'ben', 'cat', 'dan'].map((login, i) => (i % 2 ? x : y).invite(login, 'test')));
  await x.load(true);
  assert.deepEqual((await x.list()).invites.map((i) => i.login).sort(), ['ann', 'ben', 'cat', 'dan'], 'concurrent invites from two instances all land');
});

test('pg profiles: an unreadable row is kept aside and the user gets the default plus a notice', { skip }, async () => {
  await db.query(`INSERT INTO mcportal_profiles (user_id, data) VALUES ('broken', $1)`, [JSON.stringify({ columns: 'nope' })]);
  const store = new PgProfileStore(db);
  const p = await store.get('broken');
  assert.deepEqual(p.columns, defaultProfile().columns);
  assert.match(store.takeNotice('broken') ?? '', /couldn't be read/);
  const kept = await db.query(`SELECT count(*)::int AS n FROM mcportal_kv WHERE key LIKE 'corrupt-profile:broken:%'`);
  assert.equal((kept.rows[0] as { n: number }).n, 1);
});

test('pg auth: OAuth state survives a restart (new AuthStore on the same database)', { skip }, async () => {
  const first = new AuthStore(pgAuthPersistence(db, 'auth-test'));
  const client = await first.registerClient({ client_name: 'Test', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] });
  const tokens = await first.issueTokens({ userId: 'github-1', githubId: 1, login: 'octo' }, client.client_id, 'https://x/mcp', 'mcportal');

  const restarted = new AuthStore(pgAuthPersistence(db, 'auth-test'));
  assert.equal((await restarted.getClient(client.client_id))?.client_name, 'Test');
  assert.equal((await restarted.verifyAccess(tokens.access_token, 'https://x/mcp'))?.userId, 'github-1');
  const stored = await db.query(`SELECT value::text AS v FROM mcportal_kv WHERE key = 'auth-test'`);
  assert.doesNotMatch((stored.rows[0] as { v: string }).v, new RegExp(tokens.access_token), 'only hashes are stored');
});

test('pg import: copies file profiles and auth.json once, never overwrites, skips junk', { skip }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcportal-import-'));
  try {
    await writeFile(path.join(dir, 'github-42.json'), JSON.stringify({ ...defaultProfile(), name: 'From file', onboarded: true }));
    await writeFile(path.join(dir, 'u1.json'), JSON.stringify({ ...defaultProfile(), name: 'Should not overwrite' }));
    await writeFile(path.join(dir, 'auth.json'), JSON.stringify({ clients: {}, tokens: {} }));
    await writeFile(path.join(dir, 'bad.json'), '{not json');
    await writeFile(path.join(dir, 'github-42.corrupt-1.json'), '{}');

    const first = await importFiles(db, dir);
    assert.deepEqual(first, { skipped: false, profiles: 1, auth: true });
    const store = new PgProfileStore(db);
    assert.equal((await store.get('github-42')).name, 'From file');
    assert.equal((await store.get('u1')).name, 'Mine', 'existing rows win');

    assert.deepEqual(await importFiles(db, dir), { skipped: true, profiles: 0, auth: false }, 'runs once');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pg clips: round-trip, search, tags, paging, isolation, limits; v1 upgrades in place', { skip }, async () => {
  const { buildClip, ClipError, CLIP_LIMITS } = await import('../src/clips.ts');
  const { PgClipStore } = await import('../src/db.ts');
  const store = new PgClipStore(db);
  // A v1 database (what production had) is upgraded in place.
  await db.query(`UPDATE mcportal_meta SET value = '1' WHERE key = 'schema_version'`);
  await ensureSchema(db);
  const version = await db.query<{ value: string }>(`SELECT value FROM mcportal_meta WHERE key = 'schema_version'`);
  assert.equal(version.rows[0]!.value, (await import('../src/db/schema.ts')).SCHEMA_VERSION);

  const t0 = new Date('2026-09-01T00:00:00Z');
  const a = buildClip({ kind: 'quote', text: 'Point-in-time recovery, 100% of the time', tags: ['infra'] }, t0);
  const b = buildClip({ kind: 'table', table: '| a | b |\n|---|---|\n| 1 | 2 |' }, new Date('2026-09-02T00:00:00Z'));
  await store.add('u1', a);
  await store.add('u1', b);
  await store.add('u2', buildClip({ kind: 'quote', text: 'recovery for someone else' }));
  await store.add('literal_owner', buildClip({ kind: 'quote', text: '100 days' }));
  assert.deepEqual(await store.list('literal_owner', { query: '100%' }), [], 'full-text parser must not strip literal percent');

  assert.deepEqual((await store.get('u1', b.id))?.data, b.data);
  assert.equal(await store.get('u2', a.id), undefined, 'scoped by user');
  assert.deepEqual((await store.list('u1')).map((c) => c.id), [b.id, a.id], 'newest first');
  assert.equal((await store.list('u1'))[0]!.hasOwnProperty('data'), false, 'lists carry no content');
  assert.deepEqual((await store.list('u1', { query: 'RECOVERY time' })).map((c) => c.id), [a.id]);
  assert.deepEqual((await store.list('u1', { query: '100%' })).map((c) => c.id), [a.id], 'wildcards match literally');
  assert.equal((await store.list('u1', { query: '_' })).length, 0);
  assert.deepEqual((await store.list('u1', { tag: '#Infra' })).map((c) => c.id), [a.id]);
  assert.deepEqual((await store.list('u1', { kind: 'table' })).map((c) => c.id), [b.id]);
  assert.deepEqual((await store.list('u1', { before: b.createdAt })).map((c) => c.id), [a.id]);

  const updated = await store.update('u1', a.id, { title: 'PITR', tags: ['ops'] });
  assert.equal(updated?.title, 'PITR');
  assert.deepEqual((await store.list('u1', { tag: 'ops' })).map((c) => c.title), ['PITR']);
  assert.equal(await store.update('u2', a.id, { title: 'stolen' }), undefined);
  assert.equal(await store.delete('u2', a.id), false);
  assert.deepEqual(await store.usage('u1'), { count: 2, bytes: updated!.bytes + b.bytes });
  assert.equal(await store.delete('u1', a.id), true);

  const cap = CLIP_LIMITS.bytesPerUser;
  (CLIP_LIMITS as any).bytesPerUser = 10;
  try {
    await assert.rejects(store.add('u1', buildClip({ kind: 'quote', text: 'over' })), ClipError);
  } finally {
    (CLIP_LIMITS as any).bytesPerUser = cap;
  }
});

test('pg deletion: a profile (and its kept corrupt copies) and all clips of one user', { skip }, async () => {
  const { buildClip } = await import('../src/clips.ts');
  const { PgClipStore } = await import('../src/db.ts');
  const profiles = new PgProfileStore(db);
  const clips = new PgClipStore(db);
  await profiles.put('del_1', validateProfile({ ...defaultProfile(), name: 'Doomed' }));
  await profiles.put('keep', validateProfile({ ...defaultProfile(), name: 'Kept' }));
  await db.query(`INSERT INTO mcportal_kv (key, value) VALUES ('corrupt-profile:del_1:1', '{}'), ('corrupt-profile:del%1:1', '{}')`);
  await clips.add('del_1', buildClip({ kind: 'quote', text: 'a' }));
  await clips.add('del_1', buildClip({ kind: 'quote', text: 'b' }));
  await clips.add('keep', buildClip({ kind: 'quote', text: 'c' }));
  await profiles.delete('del_1');
  assert.equal(await clips.deleteAll('del_1'), 2);
  assert.equal((await profiles.versioned('del_1')).rev, 0);
  assert.equal((await profiles.get('keep')).name, 'Kept');
  assert.equal((await clips.list('keep')).length, 1);
  const kv = await db.query<{ key: string }>(`SELECT key FROM mcportal_kv WHERE key LIKE 'corrupt-profile:del%' ORDER BY key`);
  assert.deepEqual(kv.rows.map((r) => r.key), ['corrupt-profile:del%1:1'], 'the LIKE pattern is escaped: only del_1\'s copies go');
});

test('pg social: shares, feed rules, relations, hiding, reports, forget; schema version recorded', { skip }, async () => {
  const { PgSocialStore } = await import('../src/db.ts');
  const { Social } = await import('../src/social.ts');
  const { PublicProfiles } = await import('../src/public-profiles.ts');
  const { memoryPersistence } = await import('../src/accounts.ts');
  const { SCHEMA_VERSION } = await import('../src/db/schema.ts');
  const version = await db.query<{ value: string }>(`SELECT value FROM mcportal_meta WHERE key = 'schema_version'`);
  assert.equal(version.rows[0]!.value, SCHEMA_VERSION, 'ensureSchema records the current version');
  let now = Date.parse('2026-10-01T00:00:00Z');
  const profiles = new PublicProfiles(memoryPersistence());
  for (const [id, handle] of [['pa', 'pg_alice'], ['pb', 'pg_bob'], ['pc', 'pg_carol']]) await profiles.set(id!, { handle });
  const store = new PgSocialStore(db);
  const social = new Social({ store, profiles, now: () => (now += 1000) });
  for (let i = 0; i < 45; i++) await social.share('pa', { kind: 'link', title: `f${i}`, url: `https://example.com/${i}`, audience: 'followers' });
  const pub = await social.share('pa', { kind: 'link', title: 'public', url: 'https://example.com/p', audience: 'everyone' });
  await social.follow('pb', 'pg_alice');
  const first = await social.feed('pb', { limit: 30 });
  assert.equal(first.length, 30);
  assert.equal(first[0]!.title, 'public');
  const second = await social.feed('pb', { limit: 30, before: first[29]!.createdAt });
  assert.equal(second.length, 16, 'paging reaches the rest');
  assert.equal(await social.get('pc', first[1]!.id), undefined);
  assert.equal((await social.get('pc', pub.id))?.title, 'public');
  await store.setHidden(pub.id, new Date(now).toISOString());
  assert.equal(await social.get('pc', pub.id), undefined);
  assert.ok((await social.get('pa', pub.id))?.hiddenAt);
  assert.equal(await store.relate('follows', 'pb', 'pa'), false, 'follows are unique');
  await social.block('pa', 'pg_bob', true);
  assert.deepEqual(await store.outgoing('follows', 'pb'), []);
  const r = await social.report('pc', { shareId: (await social.sharesOf('pc', 'pa'))[0]?.id ?? pub.id }, 'x').catch(() => social.report('pc', { handle: 'pg_alice' }, 'x'));
  const resolved = await social.resolveReport(r.id, 'admin:t', 'dismissed');
  assert.equal(resolved?.status, 'resolved');
  await social.forget('pc');
  assert.equal((await store.reports())[0]!.reporterId, 'deleted');
  await social.forget('pa');
  assert.equal(await store.countShares('pa'), 0);
  assert.deepEqual(await store.outgoing('blocks', 'pa'), []);
});


test('pg reading: concurrent incremental events, restart, isolation, import and deletion', { skip }, async () => {
  const { PgReadingStore } = await import('../src/db.ts');
  const store = new PgReadingStore(db);
  const url = 'https://example.com/docs';
  await store.record('reader', { url, status: 'opened', anchor: { heading: 'Install', block: 2 }, progress: 0.3 });
  await Promise.all(Array.from({ length: 10 }, () => new PgReadingStore(db).record('reader', { url: url + '#heading', status: 'seen' })));
  const restarted = new PgReadingStore(db);
  assert.equal((await restarted.get('reader', url))?.progress, 0.3);
  assert.equal((await restarted.get('reader', url))?.status, 'opened');
  await store.record('reader', { url, status: 'read' });
  assert.deepEqual(await restarted.list('reader', { unfinished: true }), []);
  await store.record('reader', { url, status: 'opened', anchor: null });
  assert.equal((await restarted.get('reader', url))?.readAt, undefined);
  assert.equal((await restarted.get('reader', url))?.anchor, undefined);
  assert.equal(await store.import('reader2', await store.list('reader')), 1);
  assert.equal(await store.import('reader2', await store.list('reader')), 0);
  await store.deleteAll('reader');
  assert.deepEqual(await store.list('reader'), []);
  assert.equal((await store.list('reader2')).length, 1);
});

test('pg clips: full-text ranking, literal fallback, generated updates and v8 backfill', { skip }, async () => {
  const { buildClip } = await import('../src/clips.ts');
  const { PgClipStore } = await import('../src/db.ts');
  const store = new PgClipStore(db);
  const title = buildClip({ kind: 'quote', title: 'Backup strategy', text: 'Snapshots keep the system safe', tags: ['infra'] }, new Date('2026-09-01'));
  const body = buildClip({ kind: 'quote', title: 'Incident note', text: 'Store backups every day', tags: ['ops'] }, new Date('2026-09-02'));
  await store.add('fts_owner', title);
  await store.add('fts_owner', body);
  await store.add('fts_other', buildClip({ kind: 'quote', title: 'Backup secret', text: 'Private' }));

  // Recreate a genuine v8 table with data but no vector, then migrate twice.
  await db.query('ALTER TABLE mcportal_clips DROP COLUMN search_vector');
  await db.query(`UPDATE mcportal_meta SET value = '8' WHERE key = 'schema_version'`);
  await ensureSchema(db);
  await ensureSchema(db);
  const indexed = await db.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'mcportal_clips_search'`, [schema]);
  assert.match(indexed.rows[0]!.indexdef, /USING gin \(search_vector\)/i);
  assert.deepEqual((await store.list('fts_owner', { query: 'backups' })).map((c) => c.id), [title.id, body.id], 'stems match and title relevance outranks recency');
  assert.deepEqual((await store.list('fts_owner', { query: 'back' })).map((c) => c.id), [body.id, title.id], 'literal substring matches remain newest first');
  assert.deepEqual((await store.list('fts_owner', { query: 'the' })).map((c) => c.id), [title.id], 'stopword-only queries retain literal semantics');
  assert.deepEqual((await store.list('fts_owner', { query: 'backups', tag: 'ops' })).map((c) => c.id), [body.id]);
  assert.deepEqual((await store.list('fts_owner', { query: 'backups', before: body.createdAt, limit: 1 })).map((c) => c.id), [title.id]);
  assert.deepEqual((await store.list('fts_other', { query: 'backup' })).map((c) => c.title), ['Backup secret'], 'no other user results');

  await store.update('fts_owner', title.id, { title: 'Disaster recovery', note: 'Rehearsing restores' });
  assert.deepEqual((await store.list('fts_owner', { query: 'backups' })).map((c) => c.id), [body.id], 'generated vector removes old title');
  assert.deepEqual((await store.list('fts_owner', { query: 'restore' })).map((c) => c.id), [title.id], 'updated note is indexed');
  assert.deepEqual((await store.get('fts_owner', title.id))?.data, title.data, 'migration leaves content intact');
});

test('db: reading sessions and watch leases survive instances, CAS protects changes and file migration is additive', { skip }, async () => {
  const { DocumentExperienceStore, FileExperienceStore } = await import('../src/experiences.ts');
  const { pgAuthPersistence } = await import('../src/db.ts');
  const { watchAction, checkWatch } = await import('../src/reading-watches.ts');
  const { TtlCache } = await import('../src/lib/cache.ts');
  const { MemoryProfileStore } = await import('../src/store.ts');
  const dir = await mkdtemp(path.join(tmpdir(), 'mcportal-pg-experiences-'));
  try {
    const files = new FileExperienceStore(dir), now = Date.now();
    const context = { experiences: files, store: new MemoryProfileStore(), userId: 'a', cache: new TtlCache(), fetcher: async (url: string) => ({status:200,url,contentType:'text/markdown',text:'# Real evidence\n\nA retained baseline.',truncated:false}) };
    const id = (await watchAction({action:'add',kind:'page',url:'https://example.com/page.md'}, context,now)).watches[0]!.id;
    await importFiles(db,dir);
    const one = new DocumentExperienceStore(pgAuthPersistence(db,'reading-experiences')), two = new DocumentExperienceStore(pgAuthPersistence(db,'reading-experiences'));
    assert.equal((await one.get('a')).state.watches[0]!.id,id);
    const version = await one.get('a');
    await one.update('a',state => ({state:{...state,watches:state.watches.map(w=>({...w,paused:true}))},result:undefined}));
    await assert.rejects(two.replaceIf('a',version.state,version.rev),{code:'conflict'});
    await importFiles(db,dir);assert.equal((await two.get('a')).state.watches[0]!.paused,true,'migration never overwrites database changes');
    await watchAction({action:'pause',id,paused:false},{...context,experiences:one},now);
    const checked = await Promise.all([checkWatch(id,{...context,experiences:one},now),checkWatch(id,{...context,experiences:two},now)]);
    assert.equal(checked.filter(Boolean).length,1);
    assert.ok((await two.get('a')).state.watches[0]!.baseline);
    assert.equal((await one.get('b')).state.watches.length,0);
    await one.deleteAll('a');assert.equal((await two.get('a')).state.watches.length,0);
  } finally { await rm(dir,{recursive:true,force:true});  }
});

test('pg multi-instance runtime: pending OAuth, shared budget, rate limiter and worker lease', { skip }, async () => {
  const { PgPendingAuthStore, PgUsageBudget, PgRateLimiter, PgLease } = await import('../src/db.ts');
  const now = () => 1_700_000_000_000;

  // Two instances sharing pending OAuth store
  const pendingA = new PgPendingAuthStore(db);
  const pendingB = new PgPendingAuthStore(db);
  await pendingA.putTxn('t1', {
    clientId: 'c1', clientName: 'App', redirectUri: 'https://app.example/cb',
    codeChallenge: 'x'.repeat(43), resource: 'https://mcportal.example/mcp',
    browserKey: 'bk', decided: false, expiresAt: now() + 60_000,
  });
  const [claimA, claimB] = await Promise.all([pendingA.claimTxnDecision('t1', now()), pendingB.claimTxnDecision('t1', now())]);
  assert.equal([claimA, claimB].filter(Boolean).length, 1);

  await pendingA.putCode('code-1', {
    userId: 'u1', githubId: 1, login: 'l', clientId: 'c1',
    redirectUri: 'https://app.example/cb', codeChallenge: 'x'.repeat(43),
    resource: 'https://mcportal.example/mcp', expiresAt: now() + 60_000,
  });
  const [cA, cB] = await Promise.all([pendingA.consumeCode('code-1', now()), pendingB.consumeCode('code-1', now())]);
  assert.equal([cA, cB].filter(Boolean).length, 1);

  // Persisted pending sign-ins and codes are keyed by hashes; callback consumption is single-use.
  const { sha256Hex } = await import('../src/lib/ids.ts');
  await pendingA.putTxn('callback-txn', {
    clientId: 'c1', clientName: 'App', redirectUri: 'https://app.example/cb',
    codeChallenge: 'x'.repeat(43), resource: 'https://mcportal.example/mcp',
    browserKey: 'bk', decided: true, expiresAt: now() + 60_000,
  });
  await pendingA.putGithubState('callback-state', 'callback-txn', now() + 60_000);
  await pendingA.putCode('stored-code', {
    userId: 'u1', githubId: 1, login: 'l', clientId: 'c1',
    redirectUri: 'https://app.example/cb', codeChallenge: 'x'.repeat(43),
    resource: 'https://mcportal.example/mcp', expiresAt: now() + 60_000,
  });
  const { rows: stored } = await db.query<{ id: string; data: unknown }>("SELECT id, data FROM mcportal_oauth_pending");
  assert.ok(stored.some((r) => r.id === sha256Hex('stored-code')));
  for (const secret of ['callback-txn', 'callback-state', 'stored-code']) {
    assert.ok(!JSON.stringify(stored).includes('"' + secret + '"'));
  }
  const [cbA, cbB] = await Promise.all([pendingA.consumeCallback('callback-state', now()), pendingB.consumeCallback('callback-state', now())]);
  assert.equal([cbA, cbB].filter(Boolean).length, 1);

  // Two instances sharing usage budget
  const budA = new PgUsageBudget(db, { perMinute: 5, perDay: 100, globalPerDay: 1000 }, now);
  const budB = new PgUsageBudget(db, { perMinute: 5, perDay: 100, globalPerDay: 1000 }, now);
  assert.equal((await budA.take('pg-u1', 3)).ok, true);
  assert.equal((await budB.take('pg-u1', 2)).ok, true);
  assert.equal((await budA.take('pg-u1', 1)).ok, false);

  // Two instances sharing rate limiter
  const rlA = new PgRateLimiter(db, 'test:bucket', 2, 60_000, now);
  const rlB = new PgRateLimiter(db, 'test:bucket', 2, 60_000, now);
  assert.equal(await rlA.take('1.2.3.4'), true);
  assert.equal(await rlB.take('1.2.3.4'), true);
  assert.equal(await rlA.take('1.2.3.4'), false);

  // Two instances competing for worker lease
  const leaseA = new PgLease(db, 'test-worker', { owner: 'a', now });
  const leaseB = new PgLease(db, 'test-worker', { owner: 'b', now });
  const relA = await leaseA.acquire(60_000);
  assert.ok(relA);
  assert.equal(await leaseB.acquire(60_000), null);
  await relA.release();
  const relB = await leaseB.acquire(60_000);
  assert.ok(relB);
  await relB.release();
});

test('pg watch lease: reacquiring extends the existing lease; stale renewal and release cannot affect a newer one', { skip }, async () => {
  const { PgLease } = await import('../src/db.ts');
  const { DocumentExperienceStore, emptyExperiences } = await import('../src/experiences.ts');
  let clock = Date.now();
  const now = () => clock;
  const a = new PgLease(db, 'fenced-worker', { owner: 'a', now });
  const b = new PgLease(db, 'fenced-worker', { owner: 'b', now });
  const store = new DocumentExperienceStore(pgAuthPersistence(db, 'fenced-lease-test'));
  const row = async () => (await db.query<{ owner: string; token: string; expires_at: Date }>(
    "SELECT owner, token, expires_at FROM mcportal_leases WHERE name = 'fenced-worker'",
  )).rows[0];

  const first = await a.acquire(1000);
  assert.ok(first);
  clock += 500;
  assert.equal(await a.acquire(1000), null, 'the same owner does not get a second holding');
  assert.equal((await row())!.token, first.fence.token);
  assert.equal(new Date((await row())!.expires_at).getTime(), clock + 1000);

  await store.update('u', () => ({ state: emptyExperiences(), result: undefined }), first.fence);
  clock += 1000;
  assert.equal(await first.renew(), false, 'an expired lease cannot be revived');
  await assert.rejects(
    store.update('u', () => ({ state: emptyExperiences(), result: undefined }), first.fence),
    { code: 'conflict' },
    'writes fail after expiry even before another instance takes over',
  );

  const second = await b.acquire(1000);
  assert.ok(second);
  assert.notEqual(second.fence.token, first.fence.token);
  assert.equal(await first.renew(), false);
  await first.release();
  assert.equal((await row())!.token, second.fence.token);
  await second.fence.assertHeld();

  clock += 1000;
  const third = await a.acquire(1000);
  assert.ok(third);
  await first.release();
  await second.release();
  assert.equal((await row())!.token, third.fence.token, 'release matches the acquisition, not just the owner');
  await assert.rejects(
    store.update('u', () => ({ state: emptyExperiences(), result: undefined }), first.fence),
    { code: 'conflict' },
  );
  await third.release();
  assert.equal(await row(), undefined);
});

test('pg watch lease: takeover waits for an in-flight fenced write to commit', { skip }, async () => {
  const { PgLease } = await import('../src/db.ts');
  let clock = Date.now();
  const now = () => clock;
  const a = await new PgLease(db, 'blocking-fence', { owner: 'a', now }).acquire(1000);
  assert.ok(a);
  let reached!: () => void;
  let resume!: () => void;
  const checked = new Promise<void>((r) => { reached = r; });
  const gate = new Promise<void>((r) => { resume = r; });
  const wrapped: Queryable = {
    query: (text, values) => db.query(text, values),
    connect: async () => {
      const client = await db.connect!();
      return {
        release: () => client.release(),
        query: async <R,>(text: string, values?: unknown[]) => {
          const result = await client.query<R>(text, values);
          if (text.includes('FOR SHARE')) { reached(); await gate; }
          return result;
        },
      };
    },
  };
  const write = pgAuthPersistence(wrapped, 'blocking-fence').transact!(() => ({ json: '{}', result: true }), a.fence);
  let takeover: ReturnType<InstanceType<typeof PgLease>['acquire']> | undefined;
  try {
    await checked;
    clock += 1000;
    let finished = false;
    takeover = new PgLease(db, 'blocking-fence', { owner: 'b', now }).acquire(1000).finally(() => { finished = true; });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(finished, false, 'another instance cannot take over before the fenced write commits');
  } finally {
    resume();
    await write;
  }
  const next = await takeover;
  assert.ok(next);
  await a.release();
  await next.fence.assertHeld();
  await next.release();
});

async function watchFixture(key: string) {
  const { DocumentExperienceStore, emptyExperiences } = await import('../src/experiences.ts');
  const one = new DocumentExperienceStore(pgAuthPersistence(db, key));
  const two = new DocumentExperienceStore(pgAuthPersistence(db, key));
  const past = new Date(Date.now() - 60_000).toISOString();
  await one.update('watcher', () => ({
    state: {
      ...emptyExperiences(),
      watches: [1, 2].map((n) => ({
        id: 'watch_' + String(n).repeat(24), kind: 'page' as const, title: 'Page ' + n,
        url: 'https://watch-' + n + '.example.com/page', timezone: 'UTC', paused: false,
        addedAt: past, nextCheck: past, failures: 0, events: [],
      })),
    },
    result: undefined,
  }));
  return { one, two };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 5000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(check: () => boolean | Promise<boolean>, message: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(message);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('pg watch worker: heartbeat keeps a long pass alive beyond the original lease', { skip }, async () => {
  const { PgLease } = await import('../src/db.ts');
  const { startWatchWorker } = await import('../src/reading-watches.ts');
  const { silentLogger } = await import('../src/lib/log.ts');
  const { one, two } = await watchFixture('heartbeat-experiences');
  let clock = Date.now();
  const now = () => clock;
  const a = new PgLease(db, 'heartbeat-worker', { owner: 'a', now });
  const b = new PgLease(db, 'heartbeat-worker', { owner: 'b', now });
  const started = deferred();
  const resume = deferred();
  const released = deferred();
  let fetches = 0;
  const stop = startWatchWorker(one, (owner) => ({
    userId: owner, experiences: one,
    fetcher: async (url: string) => {
      fetches++;
      started.resolve();
      await resume.promise;
      return { status: 200, url, contentType: 'text/markdown', text: '# Saved page\n\nHeartbeat content.', truncated: false };
    },
  }) as unknown as import('../src/tools/kit.ts').ToolContext, silentLogger,
  { firstAfterMs: 5, everyMs: 60_000, leaseMs: 1000, heartbeatMs: 20 }, () => true,
  {
    async acquire(ttl) {
      const held = await a.acquire(ttl);
      if (!held) return null;
      return { ...held, release: async () => { await held.release(); released.resolve(); } };
    },
  });
  try {
    await within(started.promise, 'worker did not fetch');
    for (let i = 0; i < 4; i++) {
      clock += 400;
      const expected = clock;
      await until(async () => {
        const { rows } = await db.query<{ expires_at: Date }>("SELECT expires_at FROM mcportal_leases WHERE name = 'heartbeat-worker'");
        return !!rows[0] && new Date(rows[0].expires_at).getTime() === expected + 1000;
      }, 'heartbeat renews the lease');
      assert.equal(await b.acquire(1000), null);
    }
    resume.resolve();
    await within(released.promise, 'worker did not finish');
    assert.equal(fetches, 2);
    assert.ok((await two.get('watcher')).state.watches.every((w) => !!w.baseline && !w.lease));
  } finally {
    resume.resolve();
    stop();
  }
});

test('pg watch worker: a lease that expires mid-pass prevents the old instance from writing', { skip }, async () => {
  const { PgLease } = await import('../src/db.ts');
  const { startWatchWorker } = await import('../src/reading-watches.ts');
  const { silentLogger } = await import('../src/lib/log.ts');
  const { one, two } = await watchFixture('expiry-experiences');
  let clock = Date.now();
  const now = () => clock;
  const a = new PgLease(db, 'expiry-worker', { owner: 'a', now });
  const b = new PgLease(db, 'expiry-worker', { owner: 'b', now });
  const started = deferred();
  const resume = deferred();
  let oldFetches = 0;
  const context = (store: typeof one, fetcher: import('../src/types.ts').Fetcher) =>
    (owner: string) => ({ userId: owner, experiences: store, fetcher }) as unknown as import('../src/tools/kit.ts').ToolContext;
  const stops: Array<() => void> = [];
  const tracked = (lease: InstanceType<typeof PgLease>) => {
    const done = deferred();
    return {
      done,
      lease: {
        async acquire(ttl: number) {
          const held = await lease.acquire(ttl);
          return held && { ...held, release: async () => { await held.release(); done.resolve(); } };
        },
      },
    };
  };
  const first = tracked(a);
  const second = tracked(b);
  try {
    // Disable heartbeat renewal within the test so the database write itself must reject stale work.
    stops.push(startWatchWorker(one, context(one, async (url) => {
      oldFetches++;
      started.resolve();
      await resume.promise;
      return { status: 200, url, contentType: 'text/markdown', text: '# Old page\n\nStale content.', truncated: false };
    }), silentLogger, { firstAfterMs: 5, everyMs: 60_000, leaseMs: 1000, heartbeatMs: 60_000 }, () => true, first.lease));
    await within(started.promise, 'old worker did not fetch');

    clock += 1001;
    stops.push(startWatchWorker(two, context(two, async (url) => ({
      status: 200, url, contentType: 'text/markdown', text: '# New page\n\nCurrent content.', truncated: false,
    })), silentLogger, { firstAfterMs: 5, everyMs: 60_000, leaseMs: 1000 }, () => true, second.lease));
    await within(second.done.promise, 'new worker did not finish');
    const before = await pgAuthPersistence(db, 'expiry-experiences').read();
    const current = (await two.get('watcher')).state;
    assert.ok(current.watches.every((w) => w.baseline?.text.includes('Current content')), 'new worker takes over both watches');

    resume.resolve();
    await within(first.done.promise, 'old worker did not finish');
    assert.equal(oldFetches, 1, 'old worker starts no further checks');
    assert.equal(await pgAuthPersistence(db, 'expiry-experiences').read(), before, 'stale worker changes nothing');
  } finally {
    resume.resolve();
    for (const stop of stops) stop();
  }
});

test('pg migrations: two instances starting together initialize an empty database', { skip }, async () => {
  const { SCHEMA_VERSION } = await import('../src/db/schema.ts');
  const fresh = schema + '_fresh';
  await admin.query('CREATE SCHEMA ' + fresh);
  const one = await connect(URL!, { searchPath: fresh });
  const two = await connect(URL!, { searchPath: fresh });
  const blocker = await admin.connect!();
  let locked = false;
  let runs: Promise<void[]> | undefined;
  try {
    await blocker.query('BEGIN');
    locked = true;
    await blocker.query("SELECT pg_advisory_xact_lock(hashtext('mcportal:schema-migration'), hashtext($1))", [fresh]);
    runs = Promise.all([ensureSchema(one), ensureSchema(two)]);
    await until(async () => {
      const { rows } = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2 " +
        "AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
        "AND classid::bigint = (hashtext('mcportal:schema-migration')::bigint & 4294967295) " +
        "AND objid::bigint = (hashtext($1)::bigint & 4294967295)",
        [fresh],
      );
      return rows[0]!.n === 2;
    }, 'both migrations wait for the advisory lock');
    const empty = await one.query("SELECT tablename FROM pg_tables WHERE schemaname = $1", [fresh]);
    assert.equal(empty.rows.length, 0);
    await blocker.query('COMMIT');
    locked = false;
    await runs;

    const version = await one.query<{ value: string }>("SELECT value FROM mcportal_meta WHERE key = 'schema_version'");
    assert.equal(version.rows[0]!.value, SCHEMA_VERSION);
    const tables = await two.query<{ tablename: string }>('SELECT tablename FROM pg_tables WHERE schemaname = $1', [fresh]);
    assert.ok(tables.rows.some((r) => r.tablename === 'mcportal_leases'));
    assert.ok(tables.rows.some((r) => r.tablename === 'mcportal_budget_windows'));
  } finally {
    if (locked) await blocker.query('ROLLBACK').catch(() => {});
    blocker.release();
    await runs?.catch(() => {});
    await one.end?.();
    await two.end?.();
    await admin.query('DROP SCHEMA ' + fresh + ' CASCADE');
  }
});

test('pg budgets: concurrent charges are atomic, never exceed limits, and use one query', { skip }, async () => {
  const { PgUsageBudget } = await import('../src/db.ts');
  const other = await connect(URL!, { searchPath: schema });
  let clock = 1_800_000_000_000;
  const now = () => clock;
  let queries = 0;
  const counted: Queryable = { query: (text, values) => { queries++; return db.query(text, values); } };
  const counters = async () => {
    const { rows } = await db.query<{ scope: string; bucket_key: string; used: number }>(
      'SELECT scope, bucket_key, used FROM mcportal_budget_windows ORDER BY scope, bucket_key',
    );
    return rows;
  };
  const sum = (rows: Array<{ scope: string; used: number }>, scope: string) =>
    rows.filter((r) => r.scope === scope).reduce((n, r) => n + Number(r.used), 0);
  try {
    await db.query('DELETE FROM mcportal_budget_windows');
    const limits = { perMinute: 3, perDay: 5, globalPerDay: 8 };
    const a = new PgUsageBudget(counted, limits, now);
    const b = new PgUsageBudget(other, limits, now);
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      (i % 2 ? a : b).take('concurrent-' + (i % 5), 1)));
    assert.equal(results.filter((r) => r.ok).length, 8);
    assert.equal(queries, 15);
    let rows = await counters();
    for (const scope of ['day', 'minute', 'global']) assert.equal(sum(rows, scope), 8);
    for (const r of rows) if (r.scope !== 'global') assert.ok(r.used <= 3);
    const globalDenial = results.find((r) => !r.ok && r.scope === 'global');
    assert.ok(globalDenial);

    await db.query('DELETE FROM mcportal_budget_windows');
    const small = new PgUsageBudget(db, { perMinute: 2, perDay: 4, globalPerDay: 10 }, now);
    assert.deepEqual(await small.take('alice', 2), { ok: true });
    const deniedMinute = await small.take('alice', 1);
    assert.ok(!deniedMinute.ok && deniedMinute.scope === 'minute');
    rows = await counters();
    for (const scope of ['day', 'minute', 'global']) assert.equal(sum(rows, scope), 2, 'a minute denial charges nothing');

    clock += 60_000;
    assert.deepEqual(await small.take('alice', 2), { ok: true });
    const deniedDay = await small.take('alice', 1);
    assert.ok(!deniedDay.ok && deniedDay.scope === 'day');

    await db.query('DELETE FROM mcportal_budget_windows');
    const initial = new PgUsageBudget(db, { perMinute: 10, perDay: 10, globalPerDay: 1 }, now);
    const firstDenial = await initial.take('new-user', 2);
    assert.ok(!firstDenial.ok && firstDenial.scope === 'global');
    assert.deepEqual(await counters(), [], 'a refused first charge creates no counters');

    // Locking one user's window blocks that user only; another user can still be charged.
    const blocker = await other.connect!();
    let blocked: ReturnType<InstanceType<typeof PgUsageBudget>['take']> | undefined;
    try {
      assert.deepEqual(await a.take('locked-user', 1), { ok: true });
      await blocker.query('BEGIN');
      await blocker.query("SELECT 1 FROM mcportal_budget_windows WHERE scope = 'day' AND bucket_key = 'locked-user' FOR UPDATE");
      // Also hold the advisory lock the previous implementation used for every charge.
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext('budget:global'))");
      let blockedDone = false;
      blocked = b.take('locked-user', 1);
      void Promise.resolve(blocked).finally(() => { blockedDone = true; }).catch(() => {});
      assert.deepEqual(await a.take('independent-user', 1), { ok: true });
      assert.equal(blockedDone, false);
      await blocker.query('COMMIT');
      assert.deepEqual(await blocked, { ok: true });
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
      await Promise.resolve(blocked).catch(() => {});
    }
    rows = await counters();
    for (const scope of ['day', 'minute', 'global']) assert.equal(sum(rows, scope), 3);

    clock += 86_400_000;
    assert.deepEqual(await a.take('independent-user', 3), { ok: true });
    rows = await counters();
    assert.equal(sum(rows, 'global'), 3, 'expired global window starts again');
  } finally {
    await other.end?.();
  }
});
