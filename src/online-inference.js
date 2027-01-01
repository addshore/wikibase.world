// A closed Miraheze wiki can serve pages with general.readonly=false.
// Only the provider-aware importer can establish that it is open.
export function mirahezeSite(site) {
    return /(^|\.)miraheze\.org\.?$/i.test(new URL(site).hostname);
}

// Check the fresh entity, not just an earlier SPARQL result. P13 contains
// history: a generic reachability check must never reconcile or replace it.
export function canInferOnline(claims) {
    if (claims?.P13?.length || !claims?.P1?.length) return false;
    if (claims.P2?.some(c => c.mainsnak?.datavalue?.value?.id === 'Q118')) return false;
    return claims.P1.every(c => {
        try { return !mirahezeSite(c.mainsnak.datavalue.value); }
        catch { return false; }
    });
}
