// Only emit bounded, allowlisted metadata. In particular wikibase-edit errors
// may contain response bodies, URLs, tokens and stack traces. Never print them.
type Fields = Record<string, string | number>;
const apiCodes = new Set(['maxlag', 'ratelimited', 'readonly', 'badtoken', 'assertuserfailed',
    'assertbotfailed', 'notloggedin', 'permissiondenied', 'protectedpage', 'protectedpagetext',
    'editconflict', 'failed-save', 'modification-failed', 'invalid-snak', 'invalid-claim',
    'no-such-entity', 'missingtitle', 'badvalue', 'notoken', 'internal_api_error', 'blocked']);
const networkCodes = new Set(['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EAI_AGAIN','ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET',
    'CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
const actions = new Set(['login','clientlogin','query','wbgetentities','wbeditentity']);
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {};
function validStatus(v: unknown): v is number {
    return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599;
}
function retrySeconds(v: unknown): number | undefined {
    if (typeof v !== 'string' || v.length > 40) return;
    if (/^\d{1,15}$/.test(v)) return Number(v);
    if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v)) {
        const t = Date.parse(v);
        if (Number.isFinite(t)) return Math.max(0, Math.ceil((t - Date.now()) / 1000));
    }
}
function safeRetryAfter(headers: unknown): Fields {
    const h = object(headers);
    const value = headers instanceof Headers ? headers.get('Retry-After') : h['retry-after'] ?? h['Retry-After'];
    const retryAfterSeconds = retrySeconds(value);
    return retryAfterSeconds === undefined ? {} : { retryAfterSeconds };
}
export function responseDiagnostic(response: Response): Fields {
    return { httpStatus: response.status, ...safeRetryAfter(response.headers) };
}
export class MetadataWriteDiagnosticError extends Error {
    constructor(public readonly diagnostic: Fields, message = 'Metadata write failed; inspect artifact and item history before rerunning') {
        super(message);
    }
}
export function describeWriteError(error: unknown): Fields {
    if (error instanceof MetadataWriteDiagnosticError) return error.diagnostic;
    const e = object(error);
    const bodyError = object(object(e.body).error);
    const nested = object(e.cause);
    const code = [bodyError.code,e.name,e.code].find(v => typeof v === 'string' && apiCodes.has(v)) as string | undefined;
    const networkCode = [e.code,nested.code].find(v => typeof v === 'string' && networkCodes.has(v)) as string | undefined;
    const classification = code ? 'mediawiki-api' : typeof bodyError.code === 'string' ? 'mediawiki-api-unknown-code' : networkCode ? 'network' :
        typeof e.name === 'string' && ['TimeoutError','AbortError'].includes(e.name) ? 'timeout-or-abort' :
        e.name === 'wrong response format' ? 'invalid-response-format' :
        e.message === 'Unconfirmed write; check item history before retrying' ? 'unconfirmed-write-response' :
        e.name === 'SyntaxError' ? 'invalid-response-format' : 'unknown';
    const diagnostic: Fields = { classification, ...safeRetryAfter(e.headers) };
    if (code) diagnostic.mediawikiCode = code;
    if (networkCode) diagnostic.networkCode = networkCode;
    // wikibase-edit substitutes statusCode=500 on HTTP 200 API errors. Its
    // statusCode may also come from local validation, not a server response.
    if (validStatus(e.statusCode)) diagnostic.libraryStatus = e.statusCode;
    if (validStatus(e.status)) diagnostic.httpStatus = e.status;
    if (validStatus(object(e.response).status)) diagnostic.httpStatus = object(e.response).status as number;
    if (code === 'maxlag' && typeof bodyError.lag === 'number' &&
        Number.isFinite(bodyError.lag) && bodyError.lag >= 0 && bodyError.lag < 1e9) diagnostic.maxlagSeconds = bodyError.lag;
    return diagnostic;
}

/** Observe only response status and Retry-After. wikibase-edit currently
 * drops these for non-JSON responses. The CLI writer is strictly serial;
 * scope the observer to the one call, restoring the original fetch even
 * on failure. Do not alter requests, responses, or retries. */
export async function observeMetadataWrite<T>(work: () => Promise<T>): Promise<T> {
    const original = globalThis.fetch;
    let observed: Fields = {};
    globalThis.fetch = async (input, init) => {
        observed = {};
        try {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const action = url.searchParams.get('action');
            if (action && actions.has(action)) observed.requestAction = action;
        } catch { /* No untrusted request text is recorded. */ }
        const response = await original(input, init);
        observed = { ...observed, ...responseDiagnostic(response) };
        return response;
    };
    try { return await work(); }
    catch (error) {
        throw new MetadataWriteDiagnosticError({ ...describeWriteError(error), ...observed });
    } finally { globalThis.fetch = original; }
}
