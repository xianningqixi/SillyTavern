/**
 * Per-user in-process FIFO async mutex for serializing read-modify-write
 * operations on per-account JSON files (`settings.json`, `aibar/images/index.json`).
 */
const tails = new Map();

/**
 * Run `fn` exclusively for `userHandle` within this Node process.
 * @template T
 * @param {string} userHandle
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export function withUserLock(userHandle, fn) {
    const key = String(userHandle || '__anonymous__');
    const previous = tails.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const currentTail = previous.then(() => gate);
    tails.set(key, currentTail);

    return previous.then(async () => {
        try {
            return await fn();
        } finally {
            release();
            if (tails.get(key) === currentTail) {
                tails.delete(key);
            }
        }
    });
}
