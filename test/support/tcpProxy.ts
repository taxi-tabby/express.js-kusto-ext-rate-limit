import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** Stands between a client and a real server, to take that server away without stopping it. */
export class TcpProxy {
    port = 0;
    private server?: Server;
    private readonly sockets = new Set<Socket>();
    private holding = false;

    constructor(
        private readonly targetHost: string,
        private readonly targetPort: number,
    ) {}

    /** Accepts connections, on the same port each time. */
    async up(): Promise<void> {
        const server = createServer((client) => {
            const target = connect(this.targetPort, this.targetHost);
            for (const [from, to] of [
                [client, target],
                [target, client],
            ] as const) {
                this.sockets.add(from);
                from.on('data', (data) => to.write(data));
                from.on('error', () => {});
                from.on('close', () => {
                    this.sockets.delete(from);
                    to.destroy();
                });
                if (this.holding) from.pause();
            }
        });
        await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
    }

    /** Cuts all connections and refuses new ones. */
    async down(): Promise<void> {
        const closed = new Promise((resolve) => this.server?.close(resolve));
        for (const socket of this.sockets) socket.destroy();
        await closed;
    }

    /** Keeps connections open but passes nothing on, like a server that has stopped answering. */
    hold(holding: boolean): void {
        this.holding = holding;
        for (const socket of this.sockets) holding ? socket.pause() : socket.resume();
    }
}
