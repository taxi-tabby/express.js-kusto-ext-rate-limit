import type { KustoLog } from './types';

type Level = 'Info' | 'Warn' | 'Error';

const PREFIX = '[kusto-rate-limit]';

const consoleLog: Pick<KustoLog, Level> = {
    Info: (message) => console.info(message),
    Warn: (message) => console.warn(message),
    Error: (message) => console.error(message),
};

/**
 * Writes to the console until the framework hands over its logger in `onInit`. Every message about
 * request handling goes through `once` or `sometimes`: a flood of requests must not become a flood
 * of log lines.
 */
export class Log {
    private target: Pick<KustoLog, Level> = consoleLog;
    private readonly lastWritten = new Map<string, number>();

    use(target: Pick<KustoLog, Level>): void {
        this.target = target;
    }

    write(level: Level, message: string): void {
        this.target[level](`${PREFIX} ${message}`);
    }

    /** Writes a message the first time its `id` is seen. */
    once(level: Level, id: string, message: string): void {
        this.sometimes(level, id, message, Infinity);
    }

    /** Writes at most one message per `id` in `everyMs`. Tells whether it did. */
    sometimes(level: Level, id: string, message: string, everyMs = 30_000): boolean {
        const now = performance.now();
        const last = this.lastWritten.get(id);
        if (last !== undefined && now - last < everyMs) return false;
        this.lastWritten.set(id, now);
        this.write(level, message);
        return true;
    }
}
