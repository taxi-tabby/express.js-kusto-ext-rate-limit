import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import type { Log } from './log';
import type { ResolvedOptions } from './options';

/** Longer keys are hashed, so no caller can choose how many bytes one counter entry takes. */
const MAX_KEY_LENGTH = 128;

/**
 * Who a request is counted as. Address keys and custom keys never mix: a user who picks someone
 * else's address as a user name must not be able to use up that address's quota.
 */
export async function clientKey(
    req: Request,
    res: Response,
    options: Pick<ResolvedOptions, 'key' | 'ipv6Subnet'>,
    log: Log,
): Promise<string> {
    const custom: unknown = await options.key?.(req, res);
    if (custom === undefined || custom === null || custom === '') {
        return `ip:${addressOf(req, options.ipv6Subnet, log)}`;
    }
    if (
        typeof custom !== 'string' &&
        typeof custom !== 'bigint' &&
        !(typeof custom === 'number' && Number.isFinite(custom))
    ) {
        // String(custom) would be "[object Object]", "NaN" or "true": one counter for everybody.
        throw new TypeError(
            '[kusto-rate-limit] "key" must return a string, a finite number, or nothing to count by ' +
                `client address, got ${typeof custom === 'number' ? custom : typeof custom}.`,
        );
    }
    const text = groupAddress(String(custom), options.ipv6Subnet);
    return text.length <= MAX_KEY_LENGTH
        ? `key:${text}`
        : `hash:${createHash('sha256').update(text).digest('base64url')}`;
}

function addressOf(req: Request, ipv6Subnet: number | false, log: Log): string {
    const { ip } = req;
    if (ip === undefined || isIP(ip) === 0) {
        log.once(
            'Warn',
            'unknown-address',
            'A request has no usable client address (req.ip), so all such requests share one counter. ' +
                'Check the trust proxy settings.',
        );
        return 'unknown';
    }
    warnAboutProxies(req, log);
    return groupAddress(ip, ipv6Subnet);
}

/** An IPv6 subscriber can use a new address for every request, so count the network instead. */
function groupAddress(text: string, ipv6Subnet: number | false): string {
    // A network of one address rather than the text, which can be written in many ways.
    return isIP(text) === 0 ? text : ipKeyGenerator(text, ipv6Subnet === false ? 128 : ipv6Subnet);
}

function warnAboutProxies(req: Request, log: Log): void {
    if (req.headers['x-forwarded-for'] === undefined) return;
    const trustProxy: unknown = req.app?.get('trust proxy');
    if (trustProxy === true) {
        log.once(
            'Warn',
            'trusts-everyone',
            'Express "trust proxy" is true, so any client can choose its own req.ip with an ' +
                'X-Forwarded-For header and get around address-based limits. Set the number of proxies instead.',
        );
    } else if (!trustProxy && bare(req.ip) === bare(req.socket.remoteAddress)) {
        log.once(
            'Warn',
            'ignores-proxy',
            'Requests carry X-Forwarded-For but the proxy is not trusted, so everybody behind it shares ' +
                'one counter. If there is a proxy in front, set TRUST_PROXY=true or TRUSTED_CLIENT_IP_HEADER.',
        );
    }
}

const bare = (ip: string | undefined): string | undefined => ip?.replace(/^::ffff:/i, '');
