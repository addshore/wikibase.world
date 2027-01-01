import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parseOptions } from '../src/rewrite/cli/discover-links.js';

// Exercise the same Bash helper used on ubuntu-latest, without running a bot.
// The helper uses Bash namerefs and the test uses GNU printenv.
const runner = { skip: process.platform !== 'linux' };
function trim(inputs: Record<string, string>) {
    return spawnSync('bash', ['-ec', `
        source .github/scripts/trim-inputs.sh
        trim_inputs "$@"
        printenv -0 "$@"
    `, 'test', ...Object.keys(inputs)], { encoding: 'utf8', env: { ...process.env, ...inputs } });
}

test('pasted link discovery inputs reach the parser without surrounding whitespace', runner, () => {
    const items = 'Q532,Q558,Q611,Q538,Q627';
    const result = trim({ LIMIT: '\t5\r\n', ITEMS: items + '\n', AFTER: '', ALLOWLIST: '' });
    assert.equal(result.status, 0, result.stderr);
    const [limit, ids, after, allowlist] = result.stdout.split('\0');
    assert.deepEqual([limit, ids, after, allowlist], ['5', items, '', '']);
    assert.deepEqual(parseOptions(['--limit=' + limit, '--items=' + ids, '--write']).items, items.split(','));
    for (const invalid of ['Q1,Q1', 'Q1,,Q2', 'Q1,bad']) {
        const pasted = trim({ ITEMS: invalid + '\n' });
        assert.equal(pasted.status, 0);
        assert.throws(() => parseOptions(['--items=' + pasted.stdout.split('\0')[0]]));
    }
});

test('an accidental paste cannot drop a restriction or join two lines', runner, () => {
    for (const value of [' \r\n', 'Q1\nQ2', 'Q1\rQ2']) {
        const result = trim({ LIMIT: '5', ITEMS: value });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /ITEMS/);
    }
    const result = trim({ CLOUD_FILTER: '  two words [*] \r\n', SNAPSHOT_ITEMS: ' all\n' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split('\0'), ['two words [*]', 'all', '']);
});
