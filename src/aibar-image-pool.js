import os from 'node:os';
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./aibar-image-worker.js', import.meta.url);
const MAX_WORKERS = Math.min(2, Math.max(1, (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) - 1));
const MAX_QUEUED_JOBS = 512;
const IDLE_TERMINATE_MS = 30_000;

let nextTaskId = 1;
const workers = [];
const jobQueue = [];
const sharedEntries = new Map();

function makeAbortError() {
    const err = new Error('Image generation aborted by disconnected client');
    err.name = 'AbortError';
    err.status = 499;
    return err;
}

/**
 * Create an AbortSignal tied to an Express HTTP request/response lifecycle so
 * abandoned thumbnail/cover requests (e.g. fast scroll or F5 refresh) cancel
 * queued work before consuming WASM/Jimp CPU.
 *
 * @param {import('express').Request} request
 * @param {import('express').Response} response
 * @returns {AbortSignal | undefined}
 */
export function createHttpDisconnectSignal(request, response) {
    if (!request || typeof request.on !== 'function' || !response || typeof response.on !== 'function') {
        return undefined;
    }
    const controller = new AbortController();
    const onDisconnect = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };
    const cleanup = () => {
        if (typeof request.off === 'function') request.off('aborted', onDisconnect);
        if (typeof response.off === 'function') response.off('close', onDisconnect);
    };
    request.on('aborted', onDisconnect);
    response.on('close', onDisconnect);
    response.once('finish', cleanup);
    return controller.signal;
}

function scheduleIdleShutdown(slot) {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
        if (!slot.busy) {
            const idx = workers.indexOf(slot);
            if (idx !== -1) workers.splice(idx, 1);
            void slot.worker.terminate().catch(() => {});
        }
    }, IDLE_TERMINATE_MS);
    slot.idleTimer.unref?.();
}

function spawnWorkerSlot() {
    const worker = new Worker(WORKER_URL, { execArgv: [] });
    worker.unref();
    const slot = {
        worker,
        busy: false,
        currentEntry: null,
        idleTimer: null,
    };

    worker.on('message', (msg) => {
        const entry = slot.currentEntry;
        slot.currentEntry = null;
        slot.busy = false;
        worker.unref();
        scheduleIdleShutdown(slot);

        if (entry) {
            if (msg?.ok) {
                entry.settleOk(msg.result);
            } else {
                const err = new Error(msg?.error || 'Image worker task failed');
                if (msg?.code) err.code = msg.code;
                entry.settleErr(err);
            }
        }
        pumpQueue();
    });

    worker.on('error', (error) => {
        const entry = slot.currentEntry;
        slot.currentEntry = null;
        slot.busy = false;
        const idx = workers.indexOf(slot);
        if (idx !== -1) workers.splice(idx, 1);
        if (slot.idleTimer) clearTimeout(slot.idleTimer);
        if (entry) {
            entry.settleErr(error instanceof Error ? error : new Error(String(error)));
        }
        pumpQueue();
    });

    worker.on('exit', (code) => {
        const entry = slot.currentEntry;
        slot.currentEntry = null;
        slot.busy = false;
        const idx = workers.indexOf(slot);
        if (idx !== -1) workers.splice(idx, 1);
        if (slot.idleTimer) clearTimeout(slot.idleTimer);
        if (entry) {
            entry.settleErr(new Error(`Image worker exited unexpectedly with code ${code}`));
        }
        pumpQueue();
    });

    scheduleIdleShutdown(slot);
    workers.push(slot);
    return slot;
}

function acquireIdleSlot() {
    for (const slot of workers) {
        if (!slot.busy) return slot;
    }
    if (workers.length < MAX_WORKERS) {
        return spawnWorkerSlot();
    }
    return null;
}

function pumpQueue() {
    while (jobQueue.length > 0) {
        // Drop head entries whose HTTP waiters all disconnected while waiting in queue.
        if (jobQueue[0].cancelled) {
            jobQueue.shift();
            continue;
        }
        const slot = acquireIdleSlot();
        if (!slot) break;

        const entry = jobQueue.shift();
        if (!entry || entry.cancelled) continue;

        entry.started = true;
        slot.busy = true;
        slot.currentEntry = entry;
        if (slot.idleTimer) {
            clearTimeout(slot.idleTimer);
            slot.idleTimer = null;
        }
        slot.worker.ref();
        slot.worker.postMessage({
            id: nextTaskId++,
            action: entry.action,
            payload: entry.payload,
        });
    }
}

/**
 * Deduplicate and execute an image processing job inside the background worker
 * pool. If all waiting HTTP clients abort before the job leaves the queue, the
 * job is dropped with zero disk/CPU cost.
 *
 * @param {string} dedupeKey
 * @param {'cover' | 'thumbnail'} action
 * @param {object} payload
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export function runSharedImageJob(dedupeKey, action, payload, signal) {
    if (signal?.aborted) {
        return Promise.reject(makeAbortError());
    }

    let entry = sharedEntries.get(dedupeKey);
    if (!entry) {
        if (jobQueue.length >= MAX_QUEUED_JOBS) {
            const err = new Error('Cover queue is full');
            err.status = 503;
            return Promise.reject(err);
        }

        const waiters = new Set();
        entry = {
            dedupeKey,
            action,
            payload,
            started: false,
            settled: false,
            cancelled: false,
            waiters,
            settleOk(result) {
                if (this.settled) return;
                this.settled = true;
                sharedEntries.delete(dedupeKey);
                for (const waiter of waiters) {
                    waiter.cleanup();
                    waiter.resolve(result);
                }
                waiters.clear();
            },
            settleErr(error) {
                if (this.settled) return;
                this.settled = true;
                sharedEntries.delete(dedupeKey);
                for (const waiter of waiters) {
                    waiter.cleanup();
                    waiter.reject(error);
                }
                waiters.clear();
            },
        };
        sharedEntries.set(dedupeKey, entry);
        jobQueue.push(entry);
    }

    return new Promise((resolve, reject) => {
        const waiter = {
            resolve,
            reject,
            cleanup: () => {},
        };

        if (signal) {
            const onAbort = () => {
                entry.waiters.delete(waiter);
                waiter.cleanup();
                reject(makeAbortError());
                // Cancel the queued job if nobody else is waiting and it hasn't entered a worker yet!
                if (!entry.started && !entry.settled && entry.waiters.size === 0) {
                    entry.cancelled = true;
                    entry.settled = true;
                    sharedEntries.delete(dedupeKey);
                }
            };
            waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
            signal.addEventListener('abort', onAbort, { once: true });
        }

        entry.waiters.add(waiter);
        pumpQueue();
    });
}
