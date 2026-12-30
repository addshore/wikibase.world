import { pathToFileURL } from 'node:url';
import process from "node:process";

const DAY_MS = 24 * 60 * 60 * 1000;
// Anchor the alternate-day schedule to the first desired Cloud import date.
const anchorDay = Date.UTC(2027, 0, 1) / DAY_MS;
const londonCalendar = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** Compare UK calendar dates, not day-of-month or elapsed hours, so the
 * cadence survives month/year boundaries and daylight-saving changes. */
export function cloudImportDue(event, now = new Date()) {
    if (event === 'workflow_dispatch') return true;
    if (event !== 'schedule') throw new Error('Unexpected Cloud import event');
    const date = Object.fromEntries(londonCalendar.formatToParts(now).map(part => [part.type, part.value]));
    const day = Date.UTC(Number(date.year), Number(date.month) - 1, Number(date.day)) / DAY_MS;
    return day >= anchorDay && (day - anchorDay) % 2 === 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    console.log(`run=${cloudImportDue(process.argv[2])}`);
}
