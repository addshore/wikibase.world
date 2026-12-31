import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { describeWriteError, observeMetadataWrite } from '../src/rewrite/metadata-write-diagnostics.js';
// The library parser discards response headers/status when a proxy responds
// with HTML rather than JSON. Exercise its real parser, with no remote fetch.
import WBEdit from 'wikibase-edit';

test('observer preserves real HTTP status and retry delay on a library non-JSON failure, without retries or secrets', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    let posts = 0;
    const mock: typeof fetch = async input => {
        calls++;
        const action = new URL(String(input)).searchParams.get('action');
        if (action === 'login') return Response.json(calls === 1 ? { login: { token: 'SECRET' } } : { login: { result: 'Success' } }, { headers: { 'set-cookie': 'wiki_session=' + 'a'.repeat(32) } });
        if (action === 'query') return Response.json({ query: { tokens: { csrftoken: 'a'.repeat(42) } } });
        assert.equal(action, 'wbeditentity');
        posts++;
        return new Response('<html>SECRET</html>', { status: 429, headers: { 'Retry-After':'12', 'set-cookie':'SECRET' } });
    };
    globalThis.fetch = mock;
    try {
        // All auth and edit requests are intercepted and cannot leave the test.
        const edit = WBEdit({ instance: 'https://wikibase.world', wgScriptPath: 'w', credentials: { username: 'Addbot', password: 'SECRET' }, autoRetry: false });
        await assert.rejects(observeMetadataWrite(() => edit.entity.edit({
            id:'Q5',rawMode:true,baserevid:123,claims:[{ type:'statement',rank:'normal',mainsnak:{ property:'P53',snaktype:'value',datatype:'external-id',datavalue:{ type:'string',value:'13' } } }],
        })), (error:unknown) => {
            const diagnostic = describeWriteError(error);
            assert.equal(diagnostic.httpStatus,429);
            assert.equal(diagnostic.requestAction,'wbeditentity');
            assert.equal(diagnostic.retryAfterSeconds,12);
            assert.ok(!JSON.stringify(diagnostic).includes('SECRET'));
            return true;
        });
        assert.equal(calls,4);
        assert.equal(posts,1);
        assert.equal(globalThis.fetch,mock);
    } finally { globalThis.fetch = original; }
});
