import { readFile } from 'node:fs/promises';
import { auditWikiLinks, type LinkAuditInput } from '../link-audit.js';
import { selectLinkCandidates, type LinkExclusion } from '../link-candidates.js';

async function main() {
    const args = process.argv.slice(2);
    const values = new Map<string,string>();
    for (const arg of args) {
        const match = arg.match(/^--(input|data-links|community-links|ignore-wikidata-help|exclusions)=(.+)$/);
        if (!match || values.has(match[1])) throw Error('Usage: npm run audit:links -- --input=capture.json [--data-links=true|false] [--community-links=true|false] [--ignore-wikidata-help=true|false] [--exclusions=rules.json] (read-only; no --write)');
        values.set(match[1],match[2]);
    }
    const inputPath = values.get('input');
    if (!inputPath) throw Error('Supply --input=capture.json');
    const boolean = (key:string, defaultValue='true') => {
        const value = values.get(key) ?? defaultValue;
        if (value !== 'true' && value !== 'false') throw Error(key + ' must be true or false');
        return value === 'true';
    };
    const dataLinks = boolean('data-links'), communityLinks = boolean('community-links');
    if (!dataLinks && !communityLinks) throw Error('Select data links, community links or both');
    const input = JSON.parse(await readFile(inputPath,'utf8')) as LinkAuditInput;
    const exclusionsPath = values.get('exclusions');
    const exclusions = exclusionsPath ? JSON.parse(await readFile(exclusionsPath,'utf8')) as LinkExclusion[] : undefined;
    const audit = auditWikiLinks(input);
    const selection = selectLinkCandidates(audit,{dataLinks,communityLinks,ignoreWikidataHelp:boolean('ignore-wikidata-help','false'),exclusions});
    console.error(JSON.stringify({audit:audit.summary,selection:{modes:selection.modes,available:selection.available,
        included:selection.included,excluded:selection.excluded,disabled:selection.disabled}}));
    console.log(JSON.stringify({...audit,selection},null,2));
}
main().catch(error=>{console.error(error instanceof Error?error.message:'Link audit failed');process.exitCode=1;});
