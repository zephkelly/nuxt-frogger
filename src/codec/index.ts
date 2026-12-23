/**
 * `nuxt-frogger/codec`: the body codec the client queues use, for an app that
 * wants the same envelope on a route of its own.
 *
 * ```ts
 * import { encodeBody, decodeBody, hashName, canEncodeBody } from 'nuxt-frogger/codec'
 * ```
 */

// Explicit `.js`: the specifier crosses out of this build entry, so mkdist
// leaves it verbatim and it must already resolve under plain Node ESM.
export {
    ENVELOPE_PREFIX,
    FroggerCodecError,
    canEncodeBody,
    isEncodedBody,
    encodeBody,
    decodeBody,
    hashName,
} from '../runtime/shared/utils/codec.js'
export type {
    FroggerCodecErrorCode,
    DecodeBodyOptions,
    HashNameOptions,
} from '../runtime/shared/utils/codec.js'
