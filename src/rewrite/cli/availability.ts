import { appendFileSync } from 'node:fs';
import { reviewAvailability } from '../availability.js';

if (process.argv.length !== 3) throw Error('Pass online, offline or a comma-separated QID list');
const report = await reviewAvailability(process.argv[2]);
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['## Availability review (no edits)', report.checked, 'Selection: ' + report.selection + ' (' + report.registryItems + ' registry items read)', '',
        ...Object.entries(report.providerErrors).filter(([, error]) => error).map(([provider, error]) => provider + ': ' + error),
        ...Object.entries(report.results.reduce<Record<string, number>>((counts, row) => {
            counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
            return counts;
        }, {})).map(([outcome, count]) => '- ' + outcome + ': ' + count),
        '', '| World item | Outcome | Reason |',
        '|---|---|---|'];
    for (const row of report.results.filter(r => ['review', 'provider-unavailable'].includes(r.outcome))) {
        const host = row.site?.match(/^https?:\/\/([a-z0-9.-]+)(?:\/|$)/i)?.[1] ?? 'Check URL';
        const link = `[${host} (${row.id})](https://wikibase.world/wiki/Item:${row.id})`;
        const outcome = 'proposed' in row ? row.proposed : row.outcome;
        lines.push(`| ${link} | ${outcome} | ${row.reason} |`);
    }
    lines.push('', 'See the availability-review artifact (availability.json) for all results, request URLs and HTTP response statuses.', '');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}
