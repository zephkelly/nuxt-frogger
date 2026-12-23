import { canEncodeBody, encodeBody } from './codec'

/** Per-body cap on the page-exit path: the beacon quota is shared page-wide. */
export const BEACON_MAX_BYTES = 16 * 1024

const ENCODED_CONTENT_TYPE = 'text/plain;charset=UTF-8'

/** What a POST is made of, encoded or not. */
export interface IngestBody {
    body: string | object
    headers?: Record<string, string>
}

/** Only posts to the app's own ingest path are encoded: nothing else can read them. */
export function encodesPost(
    ingest: { path: string, encode: boolean } | undefined,
    endpoint: string | false | undefined,
): boolean {
    return !!ingest?.encode && endpoint === ingest.path && canEncodeBody()
}

export async function encodedBody(value: object): Promise<IngestBody> {
    return { body: await encodeBody(value), headers: { 'content-type': ENCODED_CONTENT_TYPE } }
}

/**
 * Hand a body to the browser as the page goes: a beacon, else a keepalive
 * fetch. A beacon cannot carry headers, so a destination needing them skips it.
 */
export function sendOnExit(
    url: string,
    body: string,
    options: { headers?: Record<string, string>, encoded?: boolean } = {},
): void {
    if (!options.headers && tryBeacon(url, body)) return

    try {
        void fetch(url, {
            method: 'POST',
            keepalive: true,
            headers: {
                'content-type': options.encoded ? ENCODED_CONTENT_TYPE : 'application/json',
                ...options.headers,
            },
            body,
        })
    }
    catch {
        // Nothing further to try: the page is going away.
    }
}

function tryBeacon(url: string, body: string): boolean {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
        return false
    }

    // Measure before calling: an oversize body is refused and must fall through.
    if (new Blob([body]).size > BEACON_MAX_BYTES) return false

    try {
        return navigator.sendBeacon(url, body)
    }
    catch {
        return false
    }
}
