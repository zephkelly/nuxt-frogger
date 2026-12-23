/**
 * The body codec: `f1.` + base64url(deflate-raw(JSON)).
 *
 * Obfuscation, not encryption: the decoder ships in every bundle. TLS protects
 * the wire and the scrubber keeps personal data out of it.
 *
 * Web APIs only and no imports, so it loads in a browser, in Nitro on any
 * preset and in a plain test.
 */

/** Version tag, so a later format can be told apart from this one. */
export const ENVELOPE_PREFIX = 'f1.'

const FORMAT = 'deflate-raw'

export type FroggerCodecErrorCode = 'BAD_ENCODING' | 'TOO_LARGE' | 'UNSUPPORTED'

export class FroggerCodecError extends Error {
    constructor(readonly code: FroggerCodecErrorCode, message: string) {
        super(message)
        this.name = 'FroggerCodecError'
    }
}

let supported: boolean | undefined

/**
 * Whether this runtime can encode and decode. Safari before 16.4 has no
 * `CompressionStream`, so a client checks here and sends plain JSON instead.
 */
export function canEncodeBody(): boolean {
    if (supported === undefined) {
        try {
            void new CompressionStream(FORMAT)
            void new DecompressionStream(FORMAT)
            supported = true
        }
        catch {
            supported = false
        }
    }
    return supported
}

export function isEncodedBody(body: unknown): body is string {
    return typeof body === 'string' && body.startsWith(ENVELOPE_PREFIX)
}

export async function encodeBody(value: unknown): Promise<string> {
    if (!canEncodeBody()) {
        throw new FroggerCodecError('UNSUPPORTED', 'This runtime has no deflate-raw CompressionStream')
    }

    const json = JSON.stringify(value)
    if (json === undefined) {
        throw new FroggerCodecError('BAD_ENCODING', 'The value has no JSON form')
    }

    const bytes = await transform(new TextEncoder().encode(json), new CompressionStream(FORMAT))

    return ENVELOPE_PREFIX + toBase64Url(bytes)
}

export interface DecodeBodyOptions {
    /**
     * Ceiling on the INFLATED size. A small body can inflate to gigabytes, so
     * anything decoding untrusted input sets it.
     */
    maxBytes?: number
}

export async function decodeBody<T = unknown>(body: string, options: DecodeBodyOptions = {}): Promise<T> {
    if (!isEncodedBody(body)) {
        throw new FroggerCodecError('BAD_ENCODING', `An encoded body starts with "${ENVELOPE_PREFIX}"`)
    }
    if (!canEncodeBody()) {
        throw new FroggerCodecError('UNSUPPORTED', 'This runtime has no deflate-raw DecompressionStream')
    }

    const compressed = fromBase64Url(body.slice(ENVELOPE_PREFIX.length))

    try {
        const bytes = await transform(compressed, new DecompressionStream(FORMAT), options.maxBytes)
        return JSON.parse(new TextDecoder().decode(bytes)) as T
    }
    catch (error) {
        if (error instanceof FroggerCodecError) throw error
        throw new FroggerCodecError('BAD_ENCODING', 'The body could not be decompressed and parsed')
    }
}

export interface HashNameOptions {
    salt?: string
}

/**
 * A short, stable, synchronous hash of a name (cyrb53, base 36), for keeping
 * plain names off the wire. Not a secret: anyone with the bundle can hash its
 * strings and match them. Apps store the output, so it never changes.
 */
export function hashName(name: string, options: HashNameOptions = {}): string {
    return cyrb53((options.salt ?? '') + name).toString(36)
}

function cyrb53(input: string): number {
    let h1 = 0xdeadbeef
    let h2 = 0x41c6ce57
    for (let i = 0; i < input.length; i++) {
        const ch = input.charCodeAt(i)
        h1 = Math.imul(h1 ^ ch, 2654435761)
        h2 = Math.imul(h2 ^ ch, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

async function transform(
    input: Uint8Array<ArrayBuffer>,
    stream: CompressionStream | DecompressionStream,
    maxBytes?: number,
): Promise<Uint8Array> {
    const writer = stream.writable.getWriter()
    // Not awaited here: the write settles only once the readable side is drained.
    const written = writer.write(input).then(() => writer.close())
    written.catch(() => {})

    const reader = stream.readable.getReader()
    const chunks: Uint8Array[] = []
    let total = 0

    for (;;) {
        const { done, value } = await reader.read()
        if (done) break

        total += value.byteLength
        if (maxBytes && total > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new FroggerCodecError('TOO_LARGE', `The body inflates past ${maxBytes} bytes`)
        }
        chunks.push(value)
    }

    await written

    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
    }
    return out
}

function toBase64Url(bytes: Uint8Array): string {
    let binary = ''
    // In slices: spreading a large array into one call overflows the stack.
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
        throw new FroggerCodecError('BAD_ENCODING', 'The body is not base64url')
    }

    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}
