export const DEFAULT_DISCORD_FETCH_CONCURRENCY = 8;
const MAX_FETCH_CONCURRENCY = 16;

export function normalizeDiscordFetchConcurrency(value) {
    const number = Number(value);
    return Number.isInteger(number) && number >= 1 && number <= MAX_FETCH_CONCURRENCY
        ? number : DEFAULT_DISCORD_FETCH_CONCURRENCY;
}

/**
 * 所有请求共享附件槽位；槽位直到发布结束才释放，限制下载和待解析附件的总量。
 * 发布队列覆盖单项和批量入口，避免同名文件覆盖、哈希查重和版本号竞态。
 */
export function createDiscordPublishQueue({ fetchConcurrency = DEFAULT_DISCORD_FETCH_CONCURRENCY, maxPending = 100 } = {}) {
    const concurrency = normalizeDiscordFetchConcurrency(fetchConcurrency);
    const pending = [];
    let active = 0;
    let publishTail = Promise.resolve();

    function publish(task) {
        const operation = publishTail.then(task);
        publishTail = operation.catch(() => {});
        return operation;
    }

    function drain() {
        while (active < concurrency && pending.length) {
            const { task, resolve, reject } = pending.shift();
            active += 1;
            Promise.resolve().then(task).then(resolve, reject).finally(() => {
                active -= 1;
                drain();
            });
        }
    }

    function schedule(task) {
        if (active >= concurrency && pending.length >= maxPending) {
            return Promise.reject(Object.assign(new Error('导入队列已满，请稍后重试'), { status: 503 }));
        }
        return new Promise((resolve, reject) => {
            pending.push({ task, resolve, reject });
            drain();
        });
    }

    async function run(items, { fetchItem, publishItem }) {
        return Promise.all(items.map((item, index) => schedule(async () => {
            const fetched = await fetchItem(item, index);
            return publish(() => publishItem(item, fetched, index));
        }).catch(error => ({ status: 'failed', error }))));
    }

    return { run, publish };
}
