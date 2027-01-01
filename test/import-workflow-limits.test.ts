import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('all four import workflow entry points default to all and keep explicit caps', { skip: process.platform !== 'linux' }, () => {
    const jobs = [
        ['cloud', 'CLOUD_LIMIT', { CLOUD_WRITE: 'true' }, false],
        ['miraheze', 'MH_LIMIT', { MH_WRITE: 'true' }, false],
        ['metadata', 'METADATA_LIMIT', { METADATA_WRITE: 'true' }, true],
        ['rewrite', 'IMPORT_LIMIT', { IMPORT_WRITE: 'true', IMPORT_SOURCE: 'url-list', IMPORT_URLS: 'https://example.org' }, false],
    ] as const;
    for (const [name, variable, env, explicitAll] of jobs) {
        const yaml = readFileSync('.github/workflows/' + name + '-import.yml', 'utf8');
        assert.match(yaml, /limit:\n(?: {8}.*\n)*? {8}default: 'all'/);
        const lines = yaml.split('\n');
        const offset = lines.findIndex(line => line.includes('trim_inputs') && line.includes(variable));
        assert.ok(offset > 0);
        const from = lines.slice(0, offset).lastIndexOf('        run: |') + 1;
        let to = offset + 1;
        while (to < lines.length && (lines[to].startsWith('          ') || !lines[to].trim())) to++;
        const script = lines.slice(from, to).map(line => line.slice(10)).join('\n')
            .replace(/ ?\| tee [\w.-]+\.jsonl| > [\w.-]+\.jsonl/g, '');
        for (const value of ['', 'all', '101', ' 900\r\n', ' \r\n', '1\n2']) {
            // Run the actual workflow command assembly but substitute the
            // executing node/npm functions; no network or live bot writes.
            const result = spawnSync('bash', ['-ec', `
                node() { printf '%s\\n' "$@"; }
                npm() { printf '%s\\n' "$@"; }
                ${script}
            `], { encoding: 'utf8', env: { ...env, [variable]: value, PATH: process.env.PATH } });
            if (!value.trim() && value || value === '1\n2') {
                assert.equal(result.status, 1, name);
                assert.equal(result.stdout, '');
            } else {
                assert.equal(result.status, 0, result.stderr);
                const output = result.stdout.split('\n');
                assert.ok(output.includes('--write'));
                const wanted = !value || value === 'all' ? (explicitAll ? ['--limit=all'] : []) : ['--limit=' + value.trim()];
                assert.deepEqual(output.filter(arg => arg.startsWith('--limit=')), wanted, name);
            }
        }
    }
});

test('malformed CLI limits reject before connecting to any service', () => {
    for (const name of ['cloud', 'miraheze', 'metadata', 'google', 'list']) {
        for (const value of ['0', '1e2', ' ', '9007199254740992']) {
            const args = ['--import', 'tsx', 'src/rewrite/cli/import-' + name + '.ts', '--limit=' + value];
            if (name === 'list') args.push('https://example.org');
            const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: {}, timeout: 5000 });
            assert.equal(result.status, 1, name + ': ' + value);
            assert.match(result.stderr, /limit/i);
        }
    }
});
