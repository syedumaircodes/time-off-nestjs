import { createHmac, timingSafeEqual } from 'crypto';
import type { AuthUser, Role } from './auth.types';

const TOKEN_VERSION = 'v1';
const VALID_ROLES: Role[] = ['employee', 'manager', 'admin'];

interface TokenPayload {
  sub: string;
  role: Role;
  iat: number;
  exp: number;
}

export function signAuthToken(
  user: AuthUser,
  secret: string | undefined = process.env.AUTH_TOKEN_SECRET,
  ttlSeconds = 3600,
): string {
  if (!secret) {
    throw new Error('AUTH_TOKEN_SECRET is not configured');
  }
  if (!user.employeeId) {
    throw new Error('employeeId is required to sign a token');
  }
  if (!VALID_ROLES.includes(user.role)) {
    throw new Error('Invalid role');
  }

  const iat = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    sub: user.employeeId,
    role: user.role,
    iat,
    exp: iat + ttlSeconds,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signingInput = `${TOKEN_VERSION}.${encodedPayload}`;
  const signature = createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');

  return `${signingInput}.${signature}`;
}

export function verifyAuthToken(token: string, secret: string): AuthUser {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) {
    throw new Error('Malformed token');
  }

  const [version, encodedPayload, encodedSignature] = parts;
  const signingInput = `${version}.${encodedPayload}`;
  const expected = createHmac('sha256', secret).update(signingInput).digest();
  const provided = Buffer.from(encodedSignature, 'base64url');

  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    throw new Error('Invalid token signature');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    );
  } catch {
    throw new Error('Invalid token payload');
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid token payload');
  }
  const parsed = payload as Partial<TokenPayload>;
  if (typeof parsed.sub !== 'string' || parsed.sub.length === 0) {
    throw new Error('Invalid token subject');
  }
  if (!parsed.role || !VALID_ROLES.includes(parsed.role)) {
    throw new Error('Invalid token role');
  }
  if (
    typeof parsed.exp !== 'number' ||
    !Number.isFinite(parsed.exp) ||
    parsed.exp <= Math.floor(Date.now() / 1000)
  ) {
    throw new Error('Token expired');
  }

  return { employeeId: parsed.sub, role: parsed.role };
}
