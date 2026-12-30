import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { cloudImportDue } from '../cmd/cloud-import-cadence.js';

const scheduledAt = (date: string) => cloudImportDue('schedule', new Date(date + 'T12:17:00Z'));

describe('Cloud import alternate-day schedule', () => {
    it('begins 1 January 2027, with no extra run on 30 or 31 December', () => {
        assert.equal(scheduledAt('2026-12-30'), false);
        assert.equal(scheduledAt('2026-12-31'), false);
        assert.equal(scheduledAt('2027-01-01'), true);
        assert.equal(scheduledAt('2027-01-02'), false);
        assert.equal(scheduledAt('2027-01-03'), true);
    });

    it('alternates without resetting at a month, year or leap-day boundary', () => {
        let previous = true;
        for (let time = Date.UTC(2027, 0, 2, 12, 17); time <= Date.UTC(2029, 1, 1, 12, 17); time += 86_400_000) {
            const result = cloudImportDue('schedule', new Date(time));
            assert.notEqual(result, previous, new Date(time).toISOString());
            previous = result;
        }
    });

    it('uses the Europe/London calendar through BST (rather than UTC dates)', () => {
        // July 1 local starts at 23:00 UTC on June 30.
        assert.equal(cloudImportDue('schedule', new Date('2027-06-30T23:30:00Z')), scheduledAt('2027-07-01'));
        assert.notEqual(cloudImportDue('schedule', new Date('2027-06-30T23:30:00Z')), scheduledAt('2027-06-30'));
        assert.equal(cloudImportDue('schedule', new Date('2027-10-31T23:30:00Z')), scheduledAt('2027-10-31'));
    });

    it('never suppresses a manual dispatch and rejects unexpected events', () => {
        assert.equal(cloudImportDue('workflow_dispatch', new Date('2027-01-02T12:17:00Z')), true);
        assert.throws(() => cloudImportDue('pull_request'), /Unexpected Cloud import event/);
    });
});
