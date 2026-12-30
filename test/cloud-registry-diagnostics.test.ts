import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { loadCloudRegistry } from '../src/rewrite/cloud-import.js';

const api = new URL('https://registry.example/w/api.php');
const items = Array.from({ length: 52 }, (_, i) => `Q${i + 1}`);
const fixture = (respond: (ids: string[]) => Response | Promise<Response>): typeof fetch => async input => {
    const params = new URL(String(input)).searchParams;
    if (params.get('siprop') === 'namespaces') {
        return Response.json({ query: { namespaces: { 120: { id: 120, defaultcontentmodel: 'wikibase-item' } } } });
    }
    if (params.get('list') === 'allpages') return Response.json({ query: { allpages: items.map(id => ({ title: `Item:${id}` })) } });
    if (params.get('action') === 'wbgetentities') return respond(params.get('ids')!.split('|'));
    throw new Error('Unexpected fixture request');
};
const successfulBatch = (ids: string[]) => Response.json({ entities: Object.fromEntries(ids.map(id => [id, { id, claims: {} }])) });

describe('Cloud registry read diagnostics', () => {
    it('reports the actual failing batch, phase, status and Retry-After after an initial successful pass', async () => {
        let batches = 0;
        const fetcher = fixture(ids => {
            batches++;
            if (batches === 4) return new Response('DO NOT LOG THIS BODY', { status: 429, headers: { 'Retry-After': '45' } });
            return successfulBatch(ids);
        });
        assert.equal((await loadCloudRegistry(api, fetcher)).length, 52);
        await assert.rejects(loadCloudRegistry(api, fetcher, 'pre-write-recheck'), error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Registry read \[pre-write-recheck\] batch 2\/2 \(IDs: Q51, Q52\)/);
            assert.match(error.message, /HTTP 429; Retry-After: 45/);
            assert.doesNotMatch(error.message, /DO NOT LOG/);
            return true;
        });
        // No new retries, partial results, or subsequent batch requests.
        assert.equal(batches, 4);
    });

    it('identifies the failing initial batch when HTTP status is unavailable', async () => {
        await assert.rejects(loadCloudRegistry(api, fixture(() => {
            throw new TypeError('Sensitive request URL/token', { cause: { code: 'ECONNRESET' } });
        })), error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Registry read \[initial\] batch 1\/2 \(IDs: Q1, Q2,/);
            assert.match(error.message, /Q50\)/);
            assert.match(error.message, /HTTP status unavailable; TypeError \(ECONNRESET\)/);
            assert.doesNotMatch(error.message, /Sensitive|token/);
            return true;
        });
    });

    it('reports an HTTP error with a date-form Retry-After without emitting the body', async () => {
        await assert.rejects(loadCloudRegistry(api, fixture(() => new Response('private response content', {
            status: 503, headers: { 'Retry-After': 'Wed, 30 Dec 2026 16:00:00 GMT' },
        }))), error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /HTTP 503; Retry-After: Wed, 30 Dec 2026 16:00:00 GMT/);
            assert.doesNotMatch(error.message, /private response/);
            return true;
        });
    });

    it('reports invalid JSON, API errors and incomplete entity responses with their HTTP status', async () => {
        for (const [response, expected] of [
            [new Response('secret HTML body', { status: 200 }), /HTTP 200; invalid JSON/],
            [Response.json({ error: { info: 'secret API message' } }), /HTTP 200; API error/],
            [Response.json({}), /HTTP 200; missing entities/],
            [Response.json({ entities: {} }), /Incomplete registry entity Q1 \(HTTP 200\)/],
        ] as const) {
            await assert.rejects(loadCloudRegistry(api, fixture(() => response)), error => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /Registry read \[initial\] batch 1\/2/);
                assert.match(error.message, expected);
                assert.doesNotMatch(error.message, /secret/);
                return true;
            });
        }
    });

    it('reports a rejected response origin without logging its URL', async () => {
        const response = Response.json({ entities: {} });
        Object.defineProperty(response, 'url', { value: 'https://unexpected.example/secret?token=secret' });
        await assert.rejects(loadCloudRegistry(api, fixture(() => response)), error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /HTTP 200; unexpected response origin/);
            assert.doesNotMatch(error.message, /unexpected.example|secret/);
            return true;
        });
    });
});
