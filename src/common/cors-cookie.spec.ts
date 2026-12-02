import { ConfigService } from '@nestjs/config';
import configuration from '../config/configuration';
import { buildSessionCookieOptions } from './cookie.util';
import { isOriginAllowed } from './cors.util';

describe('Production CORS & Cookie Configuration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('auto-selects Lax/non-Secure cookies in development and None/Secure/Partitioned in production', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.PORTFOLIO_COOKIE_SAMESITE;
    delete process.env.PORTFOLIO_COOKIE_SECURE;
    delete process.env.PORTFOLIO_COOKIE_PARTITIONED;

    const devConfig = new ConfigService(configuration());
    expect(buildSessionCookieOptions(devConfig, 60_000)).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      path: '/',
      maxAge: 60_000,
    });

    process.env.NODE_ENV = 'production';
    process.env.PORTFOLIO_COOKIE_SAMESITE = '';
    process.env.PORTFOLIO_COOKIE_SECURE = '';
    process.env.PORTFOLIO_COOKIE_PARTITIONED = '';

    const prodConfig = new ConfigService(configuration());
    expect(buildSessionCookieOptions(prodConfig, 60_000)).toEqual({
      httpOnly: true,
      sameSite: 'none',
      secure: true,
      partitioned: true,
      path: '/',
      maxAge: 60_000,
    });
  });

  it('allows naveenlakmal.me, FRONTEND_URL, and wildcard origins while blocking untrusted sites', () => {
    process.env.CORS_ORIGINS =
      'https://naveenlakmal.me,https://*.naveenlakmal.me';
    process.env.FRONTEND_URL = 'https://www.naveenlakmal.me';

    const cfg = configuration();
    expect(
      isOriginAllowed('https://naveenlakmal.me/', cfg.cors.origins, false),
    ).toBe(true);
    expect(
      isOriginAllowed('https://www.naveenlakmal.me', cfg.cors.origins, false),
    ).toBe(true);
    expect(
      isOriginAllowed(
        'https://preview.naveenlakmal.me',
        cfg.cors.origins,
        false,
      ),
    ).toBe(true);
    expect(
      isOriginAllowed('https://evil.example.com', cfg.cors.origins, false),
    ).toBe(false);
    expect(
      isOriginAllowed(
        'https://my-portfolio-abc.vercel.app',
        cfg.cors.origins,
        true,
      ),
    ).toBe(true);
  });
});
