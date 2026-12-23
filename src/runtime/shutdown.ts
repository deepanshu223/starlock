// One wall-clock deadline covers every stage, including closing children and draining calls.
export function shutdownWithin(ms: number, cleanup: (remaining: () => number) => Promise<void>, force: () => void) {
    const end = performance.now() + ms;
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            try {
                force();
                reject(new Error("Hub shutdown deadline exceeded"));
            }
            catch (e) {
                reject(e);
            }
        }, ms);
    });
    return Promise.race([Promise.resolve().then(() => cleanup(() => Math.max(0, end - performance.now()))), deadline]).finally(() => clearTimeout(timer));
}
