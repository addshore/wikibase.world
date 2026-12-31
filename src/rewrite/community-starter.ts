import { createHash } from 'node:crypto';
import type { auditWikiLinks } from './link-audit.js';

type Audit = ReturnType<typeof auditWikiLinks>;
type Row = Audit['links'][number];

// Marie Curie, physicist, chemist, occupation, and cast-member examples.
// These IDs are NOT a global blacklist: they may be authored data or links.
const starterIds = new Set(['Q7186', 'Q169470', 'Q593644', 'P106', 'P161']);

// Hashes of five complete, normalized paragraphs from three byte-identical
// public Cloud starter page revisions, captured 31 Dec 2026:
// https://elizabeth.wikibase.cloud/w/index.php?oldid=1
// https://zabytk-slask.wikibase.cloud/w/index.php?oldid=1
// https://dominiopublico.wikibase.cloud/w/index.php?oldid=2
//
// To reproduce: obtain the revision's raw wikitext via Action API
// prop=revisions, rvprop=content, rvslots=main, revids=<revision ID>.
// Split on a blank line (/\r?\n[ \t]*\r?\n/). For each complete paragraph,
// starterParagraphDigest() trims outer whitespace, collapses whitespace to
// a single space and computes SHA-256 of the UTF-8 string as lowercase hex.
// The comment beside each digest identifies the paragraph without copying
// its prose. Do not hash just the URLs: the paragraph itself distinguishes a
// stock tutorial example from somebody independently writing about Curie.
const starterParagraphs = new Set([
    // Explanation of property data types (Help:Data_type).
    '43f295947c12f4e8d95ad026e908c9e1453d1de5777f4636cbba6b22e5e3e775',
    // Marie Curie occupation example (Q7186, P106, Q169470, Q593644).
    '87220307ba581a4cc78e9a1318bf9aa863ae551d2d13dcd1371ba027b40ba692',
    // Creating an item (Wikidata:Glossary#Label and #Description).
    '88bc0119830c21994ee6bf379e2255aa994bdddb4ea227d66e7f6cd92792825a',
    // Creating and describing a property (Help:Item and Help:Aliases).
    'da3750f942c9c0c3742fc9b9b8520911d59c1c0c1e2981f7ce04d12f1e8aa6e3',
    // Cast-member property example (P161).
    '441b7bc1d541d0c070fa3cad945393d35dced7166253256105d51add4be7c6ab',
]);

const stockHelp = new Set([
    'help:data type',
    'help:item',
    'help:aliases',
    'wikidata:glossary#label',
    'wikidata:glossary#description',
]);

function starterParagraphDigest(paragraph: string) {
    const normalized = paragraph.trim().replace(/\s+/g, ' ');
    return createHash('sha256').update(normalized).digest('hex');
}

function wikidataDestination(raw: string) {
    try {
        const url = new URL(raw);
        if (!['http:', 'https:'].includes(url.protocol) ||
            url.port || url.username || url.password ||
            !['wikidata.org', 'www.wikidata.org'].includes(url.hostname)) {
            return undefined;
        }

        let title = decodeURIComponent(url.pathname).replace(/_/g, ' ');
        if (title.startsWith('/entity/')) {
            title = title.slice(8);
        } else if (title.startsWith('/wiki/')) {
            title = title.slice(6);
        } else {
            return undefined;
        }

        // Check the actual destination, not the Special:MyLanguage wrapper.
        title = title.replace(/^Special:MyLanguage\//i, '');
        return {
            title,
            fragment: decodeURIComponent(url.hash),
            query: url.search,
        };
    } catch {
        return undefined;
    }
}

function isOrdinaryCommunityLink(row: Row) {
    return row.direction !== 'same-site' &&
        row.sourceEvidence === 'non-entity-namespace' &&
        row.targetEvidence === 'specific-route' &&
        row.evidence.some(evidence => evidence.method === 'ordinary-page-link');
}

function pageKey(site: string, page: { ns: number; title: string; pageid?: number }) {
    return JSON.stringify([site, page.ns, page.title, page.pageid ?? null]);
}

function helpPageKind(title: string) {
    if (/^Help:/i.test(title)) {
        return 'help';
    }
    if (/^Wikidata:Glossary(?:\/[^/]+)?$/i.test(title)) {
        return 'glossary';
    }
    return undefined;
}

function exampleId(title: string) {
    return /^(?:Property:)?(P[1-9]\d*)$/.exec(title)?.[1] ??
        /^(?:Item:)?(Q[1-9]\d*)$/.exec(title)?.[1];
}

function stockKey(destination: ReturnType<typeof wikidataDestination>) {
    if (!destination || destination.query) {
        return undefined;
    }

    const id = exampleId(destination.title);
    const help = (destination.title + destination.fragment).toLowerCase();
    if (id && starterIds.has(id) && !destination.fragment) {
        return id;
    }
    return stockHelp.has(help) ? help : undefined;
}

function sourceKeys(wikitext: string) {
    const inside = new Set<string>();
    const outside = new Set<string>();

    for (const paragraph of wikitext.split(/\r?\n[ \t]*\r?\n/)) {
        const destinationKeys = starterParagraphs.has(starterParagraphDigest(paragraph)) ? inside : outside;
        for (const match of paragraph.matchAll(/https?:\/\/[^\s<>"'\]]+/gi)) {
            const key = stockKey(wikidataDestination(match[0]));
            if (key) {
                destinationKeys.add(key);
            }
        }

        // Interwiki syntax outside a stock paragraph is additional evidence,
        // not a second proven rendered URL. Preserve on this conservative hint.
        if (destinationKeys === outside) {
            for (const match of paragraph.matchAll(/\[\[(?:d|wikidata):(?:Property:)?([PQ][1-9]\d*)\b/gi)) {
                if (starterIds.has(match[1])) {
                    outside.add(match[1]);
                }
            }
        }
    }

    return { inside, outside };
}

/**
 * Suppress only ordinary support matching a confirmed stock paragraph, or
 * hold a complete recognizable link-set as provisional when no text exists.
 * Independently authored links (including repeated destinations) survive.
 */
export function starterCommunityFilter(
    rows: Row[],
    sources: Audit['pageSources'],
    ignoreWikidataHelp = false,
    holdPartialStarter = false,
    reportedMainPages:Audit['reportedMainPages'] = [],
) {
    const normalizeTitle = (title:string)=>title.replace(/_/g,' ').trim();
    const mainPageBySite=new Map(reportedMainPages.map(page=>[page.site,normalizeTitle(page.title)]));
    const observedKeysByPage = new Map<string, Set<string>>();
    const sourceKeysByPage = new Map<string, ReturnType<typeof sourceKeys>>();

    for (const page of sources) {
        if (typeof page.wikitext !== 'string') {
            continue;
        }
        const key = pageKey(page.site, page);

        // More than one capture of a source page is ambiguous; don't filter
        // on conflicting source revisions or fall back to a URL fingerprint.
        if (sourceKeysByPage.has(key)) {
            sourceKeysByPage.set(key, { inside: new Set(), outside: new Set() });
            continue;
        }
        sourceKeysByPage.set(key, sourceKeys(page.wikitext));
    }

    // Collect evidence for the provisional fingerprint. All ten stock
    // destinations must occur together on one source page, never across pages.
    for (const row of rows) {
        if (!isOrdinaryCommunityLink(row)) {
            continue;
        }
        const destinationKey = stockKey(wikidataDestination(row.url));
        if (!destinationKey) {
            continue;
        }
        const sourcePageKey = pageKey(row.sourceSite, row.source);
        const observedKeys = observedKeysByPage.get(sourcePageKey) ?? new Set<string>();
        observedKeys.add(destinationKey);
        observedKeysByPage.set(sourcePageKey, observedKeys);
    }

    const matchedPages = new Set(
        [...observedKeysByPage]
            .filter(([, observedKeys]) => [...starterIds, ...stockHelp].every(key => observedKeys.has(key)))
            .map(([sourcePageKey]) => sourcePageKey),
    );
    const reasons = new Map<number, string>();
    const confirmedPages = new Set<string>();
    const provisionalPages = new Set<string>();
    const preservedDuplicateRows: number[] = [];

    for (const [index, row] of rows.entries()) {
        if (!isOrdinaryCommunityLink(row)) {
            continue;
        }
        const destination = wikidataDestination(row.url);
        if (!destination) {
            continue;
        }

        // General help filtering is a separate, explicitly opt-in policy.
        const helpKind = helpPageKind(destination.title);
        if (ignoreWikidataHelp && helpKind) {
            reasons.set(index, helpKind === 'help' ? 'wikidata-help-page' : 'wikidata-glossary-page');
            continue;
        }

        const destinationKey = stockKey(destination);
        if (!destinationKey) {
            continue;
        }

        // Policy for the actual reported homepage: ignore this exact stock
        // destination even if only one survives or the tutorial was edited.
        // Other destinations on that page and the same URL on other pages
        // are not suppressed by this rule. Structured claims never enter it.
        if(mainPageBySite.get(row.sourceSite)===normalizeTitle(row.source.title)){
            reasons.set(index,'reported-main-page-starter-destination');
            continue;
        }

        const sourcePageKey = pageKey(row.sourceSite, row.source);
        const capturedSourceKeys = sourceKeysByPage.get(sourcePageKey);
        if (capturedSourceKeys) {
            if (capturedSourceKeys.inside.has(destinationKey)) {
                // exturlusage deduplicates a URL, so it cannot tell whether
                // that URL also occurs elsewhere on the same source page.
                // Keep the relationship when the author reuses this destination.
                if (capturedSourceKeys.outside.has(destinationKey)) {
                    preservedDuplicateRows.push(index);
                    continue;
                }

                confirmedPages.add(sourcePageKey);
                reasons.set(index, 'confirmed-stock-paragraph');
            }

            // Source exists but no stock paragraph proves this occurrence.
            // Preserve it rather than using the less specific fingerprint.
            continue;
        }

        if (matchedPages.has(sourcePageKey)) {
            provisionalPages.add(sourcePageKey);
            reasons.set(index, 'provisional-starter-fingerprint-needs-source');
        } else if (holdPartialStarter && (observedKeysByPage.get(sourcePageKey)?.size ?? 0) >= 3) {
            // Workflow capture can be cut off mid-page: don't turn several
            // stock-like destinations into positive evidence without source.
            provisionalPages.add(sourcePageKey);
            reasons.set(index, 'provisional-partial-starter-needs-source');
        }
    }

    return {
        reasons,
        matchedPages: matchedPages.size,
        confirmedPages: confirmedPages.size,
        provisionalPages: provisionalPages.size,
        preservedDuplicateRows,
    };
}
