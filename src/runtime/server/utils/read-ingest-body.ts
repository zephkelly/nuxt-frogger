import { type H3Event, H3Error, createError } from 'h3'

import { FroggerCodecError, decodeBody, isEncodedBody } from '../../shared/utils/codec'
import { readBoundedRawBody } from './read-bounded-body'

/** Cap on the bytes received, and on the bytes an encoded body inflates to. */
export const MAX_INGEST_BYTES = 1024 * 1024

export interface BadBody {
    code: string
    message: string
}

/**
 * The value of an ingest body, plain JSON or `f1.` encoded. Read as a raw
 * string because a beacon arrives as `text/plain`, which h3's `readBody` will
 * not parse.
 */
export async function readIngestBody(event: H3Event, badBody: BadBody): Promise<unknown> {
    try {
        const raw = await readBoundedRawBody(event, MAX_INGEST_BYTES)
        if (!raw) throw new Error('empty body')

        return isEncodedBody(raw)
            ? await decodeBody(raw, { maxBytes: MAX_INGEST_BYTES })
            : JSON.parse(raw)
    }
    catch (error) {
        if (error instanceof H3Error) throw error

        const reason = error instanceof FroggerCodecError ? error.code : undefined
        if (reason === 'TOO_LARGE') {
            throw createError({
                statusCode: 413,
                statusMessage: 'Request Too Large',
                data: { error: 'REQUEST_TOO_LARGE', maxSize: MAX_INGEST_BYTES },
            })
        }
        // A preset with no DecompressionStream: the app should not have `encode` on.
        if (reason === 'UNSUPPORTED') {
            throw createError({
                statusCode: 415,
                statusMessage: 'Encoded bodies are not supported here',
                data: { error: 'FROGGER_ENCODING_UNSUPPORTED' },
            })
        }

        throw createError({
            statusCode: 400,
            statusMessage: badBody.message,
            data: { error: badBody.code },
        })
    }
}
