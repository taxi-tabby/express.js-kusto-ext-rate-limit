const realTimeout = globalThis.setTimeout;
const realNow = performance.now.bind(performance);

/**
 * Stops the clock. From then on time passes only with `jest.advanceTimersByTime()` and its async form,
 * while requests go on as usual. So it does not matter how fast the computer is.
 * `jest.useRealTimers()` starts it again.
 */
export function stopClock(): void {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'] });
}

/** Waits in real time, also while the clock is stopped. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => void realTimeout(resolve, ms));

/** Waits in real time until something has happened, for as long as a slow computer may need. */
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
    for (const start = realNow(); !(await condition()); await sleep(20)) {
        if (realNow() - start > 20_000) throw new Error(`gave up waiting until ${condition}`);
    }
}
