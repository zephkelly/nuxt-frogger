import { describe, it, expect } from 'vitest'

import {
    FroggerCodecError,
    canEncodeBody,
    decodeBody,
    encodeBody,
    hashName,
    isEncodedBody,
} from '../src/runtime/shared/utils/codec'

describe('body codec', () => {
    it('round-trips a value through the f1 envelope', async () => {
        const value = { logs: [{ msg: 'ünïcode 🐸', n: 1.5, ok: true, none: null }] }

        const body = await encodeBody(value)

        expect(canEncodeBody()).toBe(true)
        expect(body).toMatch(/^f1\.[A-Za-z0-9_-]+$/)
        expect(isEncodedBody(body)).toBe(true)
        await expect(decodeBody(body)).resolves.toEqual(value)
    })

    it('handles a body larger than one conversion slice', async () => {
        const value = { rows: Array.from({ length: 20_000 }, (_, i) => `${i}-${Math.sin(i)}`) }

        await expect(decodeBody(await encodeBody(value))).resolves.toEqual(value)
    })

    it('leaves plain JSON alone', () => {
        expect(isEncodedBody('{"logs":[]}')).toBe(false)
    })

    it('refuses to inflate past the cap', async () => {
        const body = await encodeBody({ pad: 'a'.repeat(100_000) })

        expect(body.length).toBeLessThan(1000)
        await expect(decodeBody(body, { maxBytes: 1000 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    })

    it.each([
        ['no prefix', '{"a":1}'],
        ['not base64url', 'f1.!!!'],
        ['not deflate', 'f1.AAAAAAAA'],
    ])('rejects a body that is %s', async (_case, body) => {
        const error = await decodeBody(body).catch(e => e as unknown)

        expect(error).toBeInstanceOf(FroggerCodecError)
        expect(error).toMatchObject({ code: 'BAD_ENCODING' })
    })

    it('refuses a value with no JSON form', async () => {
        await expect(encodeBody(undefined)).rejects.toMatchObject({ code: 'BAD_ENCODING' })
    })
})

describe('hashName', () => {
    // Apps persist these: a change here orphans what they stored.
    it.each([
        ['habits.patient.create', '285rzrg4zhu'],
        ['billing.premium', '8oropesijp'],
        ['a', '1b8ell0yict'],
        ['', '238dzkr5omg'],
        ['ünïcode.flag', '273x1v62ffz'],
    ])('pins the output for %j', (name, hash) => {
        expect(hashName(name, { salt: 'pc.flags.h1:' })).toBe(hash)
    })

    it('depends on the salt, and needs none', () => {
        expect(hashName('a', { salt: 'x' })).not.toBe(hashName('a'))
        expect(hashName('a')).toBe(hashName('a', { salt: '' }))
    })
})
