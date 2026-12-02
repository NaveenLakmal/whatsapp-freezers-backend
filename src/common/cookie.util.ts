import { ConfigService } from '@nestjs/config';
import type { CookieOptions } from 'express';

export function parseCookies(
  cookieHeader: string | undefined,
): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }

  return result;
}

export function buildSessionCookieOptions(
  config: ConfigService,
  maxAgeMs: number,
): CookieOptions {
  const sameSite =
    config.get<'lax' | 'strict' | 'none'>('portfolioChat.cookieSameSite') ??
    'lax';
  const configuredSecure =
    config.get<boolean>('portfolioChat.cookieSecure') ?? false;
  const secure = sameSite === 'none' ? true : configuredSecure;
  const partitioned =
    config.get<boolean>('portfolioChat.cookiePartitioned') ??
    sameSite === 'none';
  const domain = config.get<string | undefined>('portfolioChat.cookieDomain');

  return {
    httpOnly: true,
    sameSite,
    secure,
    path: '/',
    maxAge: maxAgeMs,
    ...(secure && partitioned ? { partitioned: true } : {}),
    ...(domain ? { domain } : {}),
  };
}

export function buildClearCookieOptions(config: ConfigService): CookieOptions {
  const opts = buildSessionCookieOptions(config, 0);
  delete opts.maxAge;
  return opts;
}
