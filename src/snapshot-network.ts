import { lookup } from 'node:dns/promises';
import { request as httpRequest, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [address, length] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, length, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
export function isPublicAddress(address: string): boolean {
    const family = isIP(address);
    return family === 4 ? !blocked.check(address, 'ipv4') :
        family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

export function validateSnapshotUrl(url: URL): void {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
        !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.endsWith('.local') ||
        url.hostname.endsWith('.localhost') || url.hostname.endsWith('.internal')) {
        throw new Error('Not a public HTTP(S) wiki URL');
    }
}

/** null means this is the final response. Explicit error mode is used by
 * identity-sensitive callers; the snapshot default still follows redirects. */
export function snapshotRedirectTarget(url: URL, response: Response, mode?: RequestRedirect): URL | null {
    if (![301, 302, 303, 307, 308].includes(response.status)) return null;
    if (mode === 'error') throw new Error('Unexpected API redirect');
    if (mode === 'manual') return null;
    const location = response.headers.get('location');
    return location ? new URL(location, url) : null;
}

/** Untrusted registry URLs must not access the runner's private network.
 * Pin the resolved public IP in the actual socket lookup (no DNS rebinding).
 * Only same-host redirects are followed, with no cookies or credentials. */
export const publicSnapshotFetch: typeof fetch = async (input, init) => {
    let url = new URL(String(input));
    const original = url.hostname;
    for (let redirects = 0; redirects <= 3; redirects++) {
        validateSnapshotUrl(url);
        if (url.hostname !== original) throw new Error('Redirected to a different host');
        const response = await new Promise<Response>((resolve, reject) => {
            const options: RequestOptions & { autoSelectFamily: boolean } = {
                agent: false,
                autoSelectFamily: false,
                method: 'GET',
                headers: Object.fromEntries(new Headers(init?.headers)),
                signal: init?.signal ?? AbortSignal.timeout(25_000),
                lookup: (hostname, _options, callback) => {
                    lookup(hostname, { all: true }).then(addresses => {
                        if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) {
                            callback(new Error('Non-public DNS address'), '', 4);
                            return;
                        }
                        const selected = addresses.find(a => a.family === 4) ?? addresses[0];
                        callback(null, selected.address, selected.family);
                    }, error => callback(error, '', 4));
                }
            };
            const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, res => {
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 4 * 1024 * 1024) { req.destroy(new Error('Response exceeds 4 MiB')); return; }
                    chunks.push(chunk);
                });
                res.on('error', reject);
                res.on('end', () => {
                    try {
                        const headers = new Headers();
                        for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
                        const status = res.statusCode ?? 500;
                        resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }));
                    } catch (error) { reject(error); }
                });
            });
            req.on('error', reject);
            req.end();
        });
        const next = snapshotRedirectTarget(url, response, init?.redirect);
        if (!next) return response;
        url = next;
    }
    throw new Error('Too many redirects');
};
