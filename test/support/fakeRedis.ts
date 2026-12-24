import { EventEmitter } from 'node:events';

/**
 * The few Redis commands the store uses, in memory. It knows the scripts by what they do, not by
 * running Lua; `redis.real.test.ts` runs the same store against a real server.
 */
export class FakeRedisServer {
    up = true;
    readonly commands: string[][] = [];
    readonly hits = new Map<string, { count: number; expiresAt: number }>();
    /** Set it to let all commands wait. */
    held?: Promise<void>;
    private readonly scripts = new Map<string, string>();

    flushScripts(): void {
        this.scripts.clear();
    }

    async run(args: string[]): Promise<unknown> {
        this.commands.push(args);
        await this.held;
        if (!this.up) throw new Error('Connection is closed.');
        const [command, ...rest] = args;
        if (command === 'PING') return 'PONG';
        if (command === 'SCRIPT') {
            const script = rest[1] as string;
            const sha = `sha${script.length}`;
            this.scripts.set(sha, script);
            return sha;
        }
        if (command === 'EVALSHA') {
            const [sha, , key, windowMs] = rest as [string, string, string, string];
            if (!this.scripts.has(sha)) throw new Error('NOSCRIPT No matching script. Please use EVAL.');
            const known = this.hits.get(key);
            const now = Date.now();
            const entry = known && known.expiresAt > now ? known : { count: 0, expiresAt: now + Number(windowMs) };
            entry.count += 1;
            this.hits.set(key, entry);
            return [entry.count, entry.expiresAt - now];
        }
        if (command === 'EVAL') {
            const entry = this.hits.get(rest[2] as string);
            if (entry !== undefined && entry.expiresAt > Date.now()) entry.count -= 1;
            return null;
        }
        throw new Error(`ERR unknown command '${command}'`);
    }
}

/** Behaves like an `ioredis` client as far as the store can see. */
export class FakeIoRedis extends EventEmitter {
    status = 'wait';
    constructor(readonly server: FakeRedisServer) {
        super();
    }
    close(): void {
        this.status = 'end';
    }
    async connect(): Promise<void> {
        if (!this.server.up) throw new Error('Connection is closed.');
        this.status = 'ready';
        this.emit('ready');
    }
    async call(command: string, ...args: string[]): Promise<unknown> {
        if (this.status !== 'ready') throw new Error(`a command was sent while the client was "${this.status}"`);
        return this.server.run([command, ...args]);
    }
}

/** Behaves like a `redis` client as far as the store can see, with its offline queue disabled. */
export class FakeNodeRedis extends EventEmitter {
    isOpen = false;
    isReady = false;
    connects = 0;
    constructor(readonly server: FakeRedisServer) {
        super();
    }
    async connect(): Promise<this> {
        if (this.isOpen) throw new Error('Socket already opened');
        this.connects += 1;
        await Promise.resolve(); // nobody promises that isOpen changes at once
        this.isOpen = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (!this.server.up) {
            this.isOpen = false;
            throw new Error('ECONNREFUSED');
        }
        this.isReady = true;
        this.emit('ready');
        return this;
    }
    close(): void {
        this.isOpen = this.isReady = false;
        this.emit('end');
    }
    async sendCommand(args: string[]): Promise<unknown> {
        if (!this.isReady) throw new Error('The client is offline');
        return this.server.run(args);
    }
}
