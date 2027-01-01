// Critical bootstrap roles enable downstream automatic discovery. We check
// their required representation only; arbitrary equivalent properties in
// other schemas need not use the exact Wikidata datatype.
const criticalRoleDatatypes = {
    P31: new Set(['wikibase-item']),
    P279: new Set(['wikibase-item']),
    P1630: new Set(['url', 'string']),
    P2888: new Set(['url', 'string']),
};

/**
 * Compare manifest declarations with independently captured property claims
 * and the two explicitly allowed exact-English instance/subclass labels.
 * A disagreement means "hold and review", not "the manifest is wrong".
 * Distinct local properties mapping to the same target are not by themselves
 * contradictions. Missing definitions or missing corroboration aren't errors.
 */
export function manifestQuality(site, props, blind, assisted) {
    const issues = [];
    const declarations = assisted.manifestDeclarations.filter(row => row.site === site);
    for (const declaration of declarations) {
        const { property, target } = declaration;
        const localDatatype = props[property]?.datatype;
        const independentStatementEvidence = blind.propertyPairs.filter(row =>
            row.site === site && row.property === property,
        );
        const alternativeLabelPredictions = blind.trustedLabelOnlyAlignments.filter(row =>
            row.site === site && row.target === target,
        );
        const conflictingLabels = blind.trustedLabelOnlyAlignments.filter(row =>
            row.site === site && row.property === property && row.target !== target,
        );

        const reasons = [];
        const criticalRole = criticalRoleDatatypes[target];
        let criticalConflict = false;

        // A role may not serve as a bootstrap for discovery if its local
        // property cannot represent that kind of relationship.
        if (criticalRole && localDatatype && !criticalRole.has(localDatatype)) {
            reasons.push('critical role declaration uses an incompatible local datatype');
            criticalConflict = true;
        }

        if (independentStatementEvidence.some(row => row.target !== target)) {
            reasons.push('independent statement mapping disagrees with manifest declaration');
            // Generic property mapping disagreement is per-property review.
            // For a declared bootstrap role, quarantine manifest-assisted
            // inference for the site rather than letting it amplify errors.
            criticalConflict ||= Boolean(criticalRole);
        }

        // The inverse Chicago case: a local item-valued "subclass of" can be
        // declared to be an unrelated Wikidata role (e.g. LibMovIt P2888).
        // An exact allowed English label gives contradictory evidence even
        // where the independent equivalent-property statement is uncaptured.
        if (conflictingLabels.length) {
            reasons.push('same local property has a contradictory independently eligible exact-English role label');
            criticalConflict ||= Boolean(criticalRole);
        }

        if (reasons.length) {
            issues.push({
                site,
                declaredTarget: target,
                declaredProperty: property,
                declaredDatatype: localDatatype,
                severity: criticalConflict ? 'critical-role-conflict' : 'mapping-disagreement',
                reasons,
                independentStatementEvidence,
                alternativeLabelPredictions,
                conflictingLabels,
            });
        }
    }

    const status = issues.some(issue => issue.severity === 'critical-role-conflict')
        ? 'hold-conflicted-manifest'
        : issues.length
            ? 'review-disagreeing-mappings'
            : 'no-clear-conflict-detected';

    return {
        site,
        status,
        issues,
        declarations,
        heldProperties: [...new Set(issues.map(issue => issue.declaredProperty))],
    };
}

/**
 * Retain actual statements, declarations and label evidence for investigation,
 * but mark contested identities as review-only and remove their eligibility
 * for cross-site property overlap/automatic role identification.
 */
export function markHeldMappings(discovery, quality) {
    const held = new Set(quality.heldProperties);
    const mark = row => {
        if (row.site === quality.site && held.has(row.property)) {
            row.autoIdentificationHeld = true;
            row.conflict = true;
        }
    };

    for (const row of discovery.propertyPairs) mark(row);
    for (const row of discovery.manifestDeclarations) mark(row);
    for (const row of discovery.trustedLabelOnlyAlignments) mark(row);

    // Keep raw roles in the report; the scan can still assess actual link
    // uses independently of a disputed mapping. Do not use a contested
    // property as a formatter-role identifier without independent evidence.
    for (const row of discovery.roles) {
        if (row.site === quality.site && held.has(row.property)) {
            row.autoIdentificationHeld = true;
        }
    }
}
