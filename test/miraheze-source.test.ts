import assert from 'node:assert/strict';
import test from 'node:test';
import { candidate, importMiraheze, parseOptions } from '../src/rewrite/miraheze-import.js';
import { readDirectory, readRepositories, verifySite, type Wiki } from '../src/rewrite/sources/miraheze.js';
import type { World } from '../src/rewrite/sources/metadata-registry.js';

const wiki = (name: string): Wiki => ({ dbname: name+'wiki', url: 'https://'+name+'.miraheze.org', sitename: 'Example',
    creationdate: '2025-01-02T03:04:05Z', public: true, active: true });
const alpha = wiki('alpha');
const directory = (rows: Wiki[]) => ({ wikidiscover: { count: rows.length,
    wikis: Object.fromEntries(rows.map(w => [w.dbname, w])) } });
const json = (query: unknown) => Response.json({ batchcomplete: true, query });
const configuration = (name: string) => ({ name, private: false, closed: false, extensions: ['wikibaserepository'] });
const site = (w: Wiki) => ({
    general: { wikiid: w.dbname, server: w.url, scriptpath: '/w', base: w.url+'/wiki/Main', sitename: w.sitename },
    namespaces: { 862: { id: 862, name: 'Property', defaultcontentmodel: 'wikibase-property' } },
    extensions: [{ name: 'WikibaseRepository' }],
});
function recorded(w: Wiki): World {
    function claim(value: unknown) { return [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'url', datavalue: { value } } }]; }
    return { id: 'Q10', lastrevid: 1, claims: { P1: claim(w.url), P2: claim({ id: 'Q118' }),
        P3: claim({ id: 'Q10' }), P5: claim({ time: '+2025-01-02T00:00:00Z', precision: 11 }) } } as World;
}

test('no default writes or unrestricted inputs', () => {
    assert.deepEqual(parseOptions([]), { limit: undefined, filter: '', after: '', write: false });
    for (const arg of ['--limit=0','--limit=9007199254740992','--limit=1e2','--limit= ','--write=true','--after=','--filter= ', '--filter=foo\nbar'])
        assert.throws(() => parseOptions([arg]));
    assert.throws(() => parseOptions(['--write','--write']));
});

test('WikiDiscover: a full batchcomplete without continuation still needs offset pagination', async () => {
    const replies = [directory([alpha]), directory([wiki('beta')]), { wikidiscover: { count: 0 } }];
    const offsets: string[] = [];
    const data = await readDirectory(async url => {
        offsets.push(new URL(String(url)).searchParams.get('wdoffset')!);
        return json(replies.shift());
    }, 1);
    assert.deepEqual(offsets, ['0','1','2']);
    assert.equal(data.length, 2);
    await assert.rejects(readDirectory(async () => json(directory([alpha])), 1), /Overlapping/);
    for (const payload of [{ warnings: {} }, { continue: {} }, { error: {} }, { batchcomplete: false }])
        await assert.rejects(readDirectory(async () => Response.json({ batchcomplete: true, query: directory([alpha]), ...payload })));
    await assert.rejects(readDirectory(async () => json({ wikidiscover: { count: 2, wikis: {} } })));
});

test('Meta config: 50 at a time; include exempt, not private, closed, locked, deleted or client-only', async () => {
    const wikis = Array.from({length: 50}, (_,i) => wiki('w'+i));
    const sizes: number[] = [];
    const enabled = await readRepositories(async url => {
        const names = new URL(String(url)).searchParams.get('wcfwikis')!.split('|');
        sizes.push(names.length);
        return json({ wikiconfig: names.map(n => n === 'w0wiki' ?
            { ...configuration(n), extensions: ['wikibaseclient'] } : configuration(n)) });
    }, [...wikis, { ...alpha, active: undefined, inactive: 'exempt' }, { ...wiki('p'), private: true, public: false },
        { ...wiki('c'), closed: true }, { ...wiki('l'), locked: true }, { ...wiki('d'), deleted: true }]);
    assert.deepEqual(sizes, [50,1]);
    assert.equal(enabled.size, 50);
    assert.ok(enabled.has(alpha.dbname));
    assert.ok(!enabled.has('w0wiki'));
    for (const bad of [[],[configuration('other')],[configuration(alpha.dbname),configuration(alpha.dbname)]])
        await assert.rejects(readRepositories(async () => json({ wikiconfig: bad }), [alpha]));
});

test('siteinfo needs the same installation, repository and actual content model; HTTP errors never mean offline', async () => {
    const info = site(alpha);
    const check = (query: unknown) => verifySite(async () => json(query), alpha, alpha.url);
    assert.equal(await check(info), 'verified');
    assert.equal(await check({ ...info, namespaces: { 862: { name:'Property' } } }), 'no-local-repository');
    assert.equal(await check({ ...info, extensions: [{name:'WikibaseClient'}] }), 'no-local-repository');
    for (const change of [{ server: 'https://wrong.org' }, { scriptpath:'/wrong' }, { wikiid:'betawiki' }])
        assert.equal(await check({ ...info, general: { ...info.general, ...change } }), 'identity-mismatch');
    for (const status of [403,404,410,500]) assert.equal(await verifySite(async () => new Response('',{status}),
        alpha,alpha.url), 'unverified-'+status);
    await assert.rejects(verifySite(async () => new Response('',{status:429}), alpha,alpha.url), /429/);
});

async function run(rows: Wiki[], world: World[], args: string[] = [], refreshed = world) {
    const actions: string[] = [], visited: string[] = [], created: string[] = [];
    const options = parseOptions(args);
    const summary = await importMiraheze(options, {
        get: async (url, init) => {
            const u = new URL(String(url));
            assert.equal(init?.redirect, 'error');
            if (u.searchParams.get('list') === 'wikidiscover') return json(directory(rows));
            if (u.searchParams.get('list') === 'wikiconfig')
                return json({ wikiconfig: u.searchParams.get('wcfwikis')!.split('|').map(configuration) });
            visited.push(u.origin);
            return json(site(rows.find(w => w.url === u.origin)!));
        },
        load: async () => world.length ? world : [{ id: 'Q1', lastrevid: 1, claims: {} }],
        emit: r => actions.push(r.action),
        write: options.write ? { refresh: async () => refreshed,
            create: async c => { created.push(c.site); return 'Q42'; } } : undefined,
    });
    return { actions, visited, created, summary };
}

test('historical domains, aliases, custom URLs and reused names block creation', async () => {
    const historical = recorded(alpha);
    historical.claims.P1[0].rank = 'deprecated';
    for (const item of [historical, { ...recorded(wiki('beta')), aliases:['alpha.miraheze.org'] },
        { ...recorded(wiki('beta')), claims: { P49: recorded(alpha).claims.P1 } }])
        assert.deepEqual((await run([alpha], [item], ['--write'])).visited, []);
    const custom = { ...alpha, url: 'https://example.org' };
    assert.deepEqual((await run([custom], [])).visited, []);
    const recycled = { ...alpha, creationdate:'2026-01-01T00:00:00Z' };
    assert.deepEqual((await run([recycled], [recorded(alpha)])).actions, ['review-reused-name']);
});

test('deletion report needs explicit provider evidence and matching inception; never edits existing items', async () => {
    const item = recorded(alpha);
    const deleted = { ...alpha, active: undefined, deleted: true, deletiondate:'2026-01-01T00:00:00Z' };
    const result = await run([deleted], [item], ['--write']);
    assert.deepEqual(result.actions, ['review-deleted']);
    assert.deepEqual(result.created, []);
    delete item.claims.P5;
    assert.deepEqual((await run([deleted], [item])).actions, ['review-unconfirmed']);
    assert.ok((await run([wiki('beta')],[item])).actions.includes('unmatched-not-offline'));
});

test('bounded verification, explicit create, fresh registry blocks a race, repeat is idempotent', async () => {
    assert.equal(parseOptions(['--limit=101']).limit, 101);
    assert.equal((await run([alpha,wiki('beta'),wiki('gamma')],[])).summary.checked, 3);
    const dry = await run([alpha,wiki('beta'),wiki('gamma')],[],['--limit=1','--after=alphawiki']);
    assert.deepEqual(dry.visited, [wiki('beta').url]);
    assert.equal(dry.summary.last, 'betawiki');
    assert.deepEqual(dry.actions,['deferred','would-create','deferred']);
    assert.deepEqual(dry.created, []);
    assert.deepEqual((await run([alpha],[],['--write'])).created,[alpha.url]);
    assert.deepEqual((await run([alpha],[],['--write'],[recorded(alpha)])).actions,['review-changed']);
    assert.deepEqual((await run([alpha],[recorded(alpha)],['--write'])).actions,['existing']);
});

test('use a clean label, a hostname alias and source dates; never synthesize a status from an error', () => {
    const planned = candidate({ ...alpha, sitename: ' 99 Seconds To Survive ' }, '2026-01-03');
    assert.equal(planned.label, '99 Seconds To Survive');
    assert.deepEqual(planned.aliases, ['alpha.miraheze.org']);
    assert.equal((planned.claims?.P5 as { value: string }).value, '2025-01-02');
    assert.deepEqual((planned.claims?.P13 as { qualifiers: unknown }).qualifiers, { P50: '2026-01-03' });
    assert.equal(candidate({ ...alpha, sitename: 'test' }, '2026-01-03').label, 'alpha.miraheze.org');
});

test('provider closure overrides a readable site even when siteinfo would look writable', async () => {
    const closed = { ...alpha, closed: true };
    const result = await run([closed], [recorded(alpha)], ['--write']);
    assert.deepEqual(result.actions, ['closed']);
    assert.deepEqual(result.visited, []);
    assert.deepEqual(result.created, []);
    const untracked = await run([closed], [], ['--write']);
    assert.deepEqual(untracked.created, []);
    assert.deepEqual(untracked.visited, []);
    // If ManageWiki reports a closure after directory enumeration, abort.
    await assert.rejects(readRepositories(async () => json({
        wikiconfig: [{ ...configuration(alpha.dbname), closed: true }],
    }), [alpha]), /Unexpected ManageWiki/);
});
