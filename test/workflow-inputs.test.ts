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

function route(inputs:Record<string,string|undefined>){
    return spawnSync('bash',['-ec',`
        source .github/scripts/link-discovery-inputs.sh
        link_discovery_inputs
        printf '%s\\0' "$SELECTION" "$ROUTE" "\${args[@]}"
    `],{encoding:'utf8',env:{...process.env,SELECTION:'',LIMIT:'5',AFTER:'',ITEMS:'',ALLOWLIST:'',LEGACY_PAGES:'',
        DATA_LINKS:'true',COMMUNITY_LINKS:'true',EXHAUSTIVE:'false',WRITE:'false',...inputs}});
}
test('manual dispatch routing is safe for default random, old API callers and explicit modes',runner,()=>{
    for(const [inputs,mode] of [
        [{},'random'],[{ITEMS:'Q10'},'explicit'],[{AFTER:'Q10'},'sequential'],[{SELECTION:'sequential'},'sequential'],
        [{SELECTION:'random'},'random'],[{SELECTION:'explicit',ITEMS:'Q10,Q11'},'explicit'],
    ] as const){
        const result=route(inputs);
        assert.equal(result.status,0,result.stderr);
        const [resolved,routeMode,...args]=result.stdout.split('\0').filter(Boolean);
        assert.equal(resolved,mode);
        assert.equal(routeMode,'single');
        assert.equal(parseOptions(args).selection,mode);
    }
    for(const inputs of [
        {SELECTION:'all',ITEMS:'Q10'}, {SELECTION:'all',AFTER:'Q10'},{SELECTION:'all',ALLOWLIST:'Q10:P55:Q1'},
        {SELECTION:'all',LEGACY_PAGES:'5'},{SELECTION:'all',EXHAUSTIVE:'true'},{SELECTION:'all',LIMIT:'25'},
        {SELECTION:'all',DATA_LINKS:'false',COMMUNITY_LINKS:'false'},{SELECTION:'all',ITEMS:'   '},{SELECTION:'all',WRITE:'invalid'},
    ])assert.equal(route(inputs).status,1);
    for(const inputs of [{SELECTION:'all'}, {SELECTION:'all',LIMIT:'',WRITE:'true'}]){
        const result=route(inputs);
        assert.equal(result.status,0,result.stderr);
        assert.deepEqual(result.stdout.split('\0').slice(0,2),['all','matrix']);
    }
    for(const inputs of [{SELECTION:'random',ITEMS:'Q10'}, {SELECTION:'explicit'},{SELECTION:'sequential',ITEMS:'Q10'},
        {SELECTION:'auto',ITEMS:'Q10',AFTER:'Q11'}]){
        const r=route(inputs);
        // Route never launches an All scan; the CLI rejects before requests.
        assert.equal(r.status,0);
        assert.throws(()=>parseOptions(r.stdout.split('\0').filter(Boolean).slice(2)));
    }
});

test('large random dispatches route to the matrix without dropping restrictions',runner,()=>{
    for(const LIMIT of ['1','25','26','100','350','6400']){
        const result=route({LIMIT});
        assert.equal(result.status,0,result.stderr);
        const [mode,path]=result.stdout.split('\0');
        assert.equal(mode,'random');
        assert.equal(path,Number(LIMIT)>25?'matrix':'single');
    }
    for(const inputs of [{AFTER:'Q1',SELECTION:'random'},{ITEMS:'Q1',SELECTION:'random'},
        {ALLOWLIST:'Q1:P55:Q2'},{LEGACY_PAGES:'5'},{EXHAUSTIVE:'true'},{DATA_LINKS:'false',COMMUNITY_LINKS:'false'}])
        assert.equal(route({LIMIT:'350',...inputs}).status,1);
    assert.equal(route({LIMIT:'6401'}).status,1);
});
