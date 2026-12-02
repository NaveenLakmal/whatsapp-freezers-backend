import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

export const RATE_LIMIT_METADATA_KEY = 'rate_limit_options';

export interface RateLimitOptions {
  scope: 'ip' | 'session';
  maxConfigKey: string;
  defaultMax: number;
  windowConfigKey?: string;
  defaultWindowMs?: number;
}

export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_METADATA_KEY, options);

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly buckets = new Map<string, number[]>();
  private lastCleanupAt = Date.now();

  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.getAllAndOverride<RateLimitOptions>(
      RATE_LIMIT_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!options) return true;

    const req = context.switchToHttp().getRequest<
      Request & {
        portfolioSession?: { visitorId: string; sessionId: string };
      }
    >();
    const res = context.switchToHttp().getResponse<Response>();

    const windowMs =
      (options.windowConfigKey
        ? this.config.get<number>(options.windowConfigKey)
        : undefined) ??
      options.defaultWindowMs ??
      60_000;
    const max =
      this.config.get<number>(options.maxConfigKey) ?? options.defaultMax;

    const identifier =
      options.scope === 'session' && req.portfolioSession?.visitorId
        ? `session:${req.portfolioSession.visitorId}`
        : `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;

    const routeKey = `${req.method}:${req.route?.path ?? req.path}:${identifier}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    this.pruneIfNeeded(now, windowMs);

    const timestamps = (this.buckets.get(routeKey) ?? []).filter(
      (ts) => ts > cutoff,
    );

    if (timestamps.length >= max) {
      const oldestInWindow = timestamps[0] ?? now;
      const retryAfterSec = Math.max(
        1,
        Math.ceil((oldestInWindow + windowMs - now) / 1000),
      );
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', '0');

      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please slow down and try again shortly.',
          retryAfterSeconds: retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    timestamps.push(now);
    this.buckets.set(routeKey, timestamps);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader(
      'X-RateLimit-Remaining',
      String(Math.max(0, max - timestamps.length)),
    );

    return true;
  }

  private pruneIfNeeded(now: number, windowMs: number): void {
    if (now - this.lastCleanupAt < Math.max(windowMs, 60_000)) {
      return;
    }
    this.lastCleanupAt = now;
    const cutoff = now - windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, fresh);
      }
    }
  }
}
