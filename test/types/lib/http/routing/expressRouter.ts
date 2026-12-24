/** Stands for the framework's `src/core/lib/http/routing/expressRouter.ts`. */
export type HandlerFunction = (req: { ip?: string }, res: { json(body: unknown): void }) => unknown;

export class ExpressRouter {
    GET(_handler: HandlerFunction, _options?: { path?: string }): ExpressRouter {
        return this;
    }
}
