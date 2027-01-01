import { appendFileSync } from 'node:fs';
import { reviewAvailability } from '../availability.js';

if (process.argv.length !== 3) throw Error('Pass a single comma-separated QID list');
const report = await reviewAvailability(process.argv[2]);
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['## Availability review (no edits)', report.checked, '', '| World item | Outcome | Reason |',
        '|---|---|---|'];
    for (const row of report.results) {
        const host = row.site?.match(/^https?:\/\/([a-z0-9.-]+)(?:\/|$)/i)?.[1] ?? 'Check URL';
        const link = `[${host} (${row.id})](https://wikibase.world/wiki/Item:${row.id})`;
        const outcome = 'proposed' in row ? row.proposed : row.outcome;
        lines.push(`| ${link} | ${outcome} | ${row.reason} |`);
    }
    lines.push('', 'See availability.json for each request URL and HTTP response status.', '');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}
