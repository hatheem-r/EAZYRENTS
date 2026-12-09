// Maximum lengths for user-supplied text. The route schemas enforce these
// with a 400; the text-length-limits migration repeats them as database
// CHECKs. Change both together.
export const MAX_LENGTH = Object.freeze({
    email: 254,
    name: 100,
    make: 50,
    model: 50,
    city: 100,
    description: 2000,
    blockReason: 200,
    idempotencyKey: 255,
})

// bcrypt only reads the first 72 bytes of a password and ignores the rest, so
// a longer password would give a false sense of strength. Limit by bytes,
// not characters, because one emoji is four bytes.
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_BYTES = 72

export function utf8Bytes(value) {
    return Buffer.byteLength(value, "utf8")
}
