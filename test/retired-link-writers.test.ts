import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { planWikiSync, WIKI_SYNC_ACTIONS } from '../src/rewrite/wiki-sync-runner.js';

test('sync all still plans ordinary claims but never fetches or proposes relationships', async () => {
    const lists: (string | null)[] = [];
    const plan = await planWikiSync({ item: 'Q100', site: 'https://source.example' }, {
        verifier: { verify: async site => ({ site }) },
        reverseDnsLookup: async () => [],
        fetch: async input => {
            lists.push(new URL(input.toString()).searchParams.get('list'));
            return Response.json({ query: { namespaces: {}, logevents: [], recentchanges: [] } });
        },
    });
    assert.equal(plan.status, 'ready');
    assert.ok(plan.syncs.some(sync => sync.property === 'P13'));
    assert.ok(!plan.syncs.some(sync => ['P55', 'P56', 'P79'].includes(sync.property)));
    assert.ok(!('relatedSyncs' in plan));
    assert.ok(!lists.includes('exturlusage'));
});

test('workflow and CLI retire links without redirecting old invocations to broader runs', () => {
    assert.deepEqual(WIKI_SYNC_ACTIONS, ['all', 'software', 'metrics', 'hosting', 'cleanup', 'activity']);
    assert.doesNotMatch(readFileSync('.github/workflows/rewrite-sync.yml', 'utf8'), /^\s*- links\s*$/m);
    const sync = ['--import', 'tsx', 'src/rewrite/cli/sync-wikis.ts'];
    for (const args of [
        [...sync, '--action=links', '--write'],
        [...sync, '--action=all', '--action=links', '--write'],
        ['cmd/tidy/fetch-external-links.js', 'example.org'],
    ]) {
        const result = spawnSync(process.execPath, args, {
            encoding: 'utf8',
            env: { TARGET_WIKIBASE_URL: 'invalid' },
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /npm run discover:links/);
    }
});
