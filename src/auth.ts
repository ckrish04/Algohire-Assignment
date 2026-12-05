import {
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  scryptSync,
  timingSafeEqual
} from "node:crypto";
import type { Request, RequestHandler } from "express";
import type { AccessRole } from "./types.js";

const TOKEN_LIFETIME_SECONDS = 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_SOURCE_ATTEMPTS = 100;
const MAX_TRACKED_LOGIN_KEYS = 10_000;
const PASSWORD_KEY_LENGTH = 64;

const ACCESS_ROLES: readonly AccessRole[] = [
  "candidate",
  "controller",
  "finance",
  "department"
];

interface ConfiguredUser {
  username: string;
  password: string;
  role: AccessRole;
  applicantId?: string;
}

export interface RateLimitedLogin {
  rateLimited: true;
}

interface StoredUser extends ConfiguredUser {
  salt: Buffer;
  passwordKey: Buffer;
}

export interface AuthenticatedUser {
  username: string;
  role: AccessRole;
  applicantId?: string;
  expiresAt: number;
}

interface TokenClaims {
  sub: string;
  role: AccessRole;
  applicantId?: string;
  exp: number;
}

function isAccessRole(value: unknown): value is AccessRole {
  return typeof value === "string" && ACCESS_ROLES.some(role => role === value);
}

function parseUsers(raw: string): ConfiguredUser[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("AUTH_USERS must be a valid JSON array");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("AUTH_USERS must contain at least one configured account");
  }

  const usernames = new Set<string>();
  const users: ConfiguredUser[] = [];
  for (const value of parsed) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Every AUTH_USERS entry must be an object");
    }
    const user = value as Record<string, unknown>;
    if (
      typeof user.username !== "string" || !/^[A-Za-z0-9._@-]{1,128}$/.test(user.username) ||
      typeof user.password !== "string" || user.password.length < 16 ||
      !isAccessRole(user.role) || usernames.has(user.username)
    ) {
      throw new Error("AUTH_USERS entries require unique usernames, passwords of at least 16 characters, and a valid role");
    }
    if (user.role === "candidate") {
      if (typeof user.applicantId !== "string" || !user.applicantId.trim()) {
        throw new Error("Candidate accounts require an applicantId");
      }
    } else if (user.applicantId !== undefined) {
      throw new Error("Only candidate accounts may specify applicantId");
    }
    usernames.add(user.username);
    users.push({
      username: user.username,
      password: user.password,
      role: user.role,
      applicantId: typeof user.applicantId === "string" ? user.applicantId.trim() : undefined
    });
  }
  return users;
}

function derivePasswordKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, PASSWORD_KEY_LENGTH, (error, key) => {
      if (error) reject(error);
      else resolve(Buffer.from(key));
    });
  });
}

function isPublicRequest(method: string, path: string): boolean {
  return (method === "GET" && path === "/api/health") ||
    (method === "POST" && path === "/api/auth/login") ||
    (method === "POST" && path === "/api/applications") ||
    (method === "GET" && /^\/api\/admit-cards\/verify\/[^/]+$/.test(path));
}

function candidateIdForRequest(request: Request, path: string): string | undefined {
  const pathMatch = path.match(
    /^\/api\/(?:payments|results|admit-cards)\/([^/]+)(?:\/(?:generate|pdf|order|verify))?$/
  );
  if (pathMatch) return decodeURIComponent(pathMatch[1]);
  if (path === "/api/admit-cards/photograph") {
    return typeof request.body?.applicantId === "string" ? request.body.applicantId : undefined;
  }
  if (path === "/api/objections") {
    return typeof request.body?.applicantId === "string" ? request.body.applicantId : undefined;
  }
  return undefined;
}

function rolesForRequest(method: string, path: string): readonly AccessRole[] | undefined {
  if (
    method === "GET" &&
    /^\/api\/(?:payments|results|admit-cards)\/[^/]+(?:\/(?:generate|pdf|order|verify))?$/.test(path)
  ) return ["candidate", "controller", ...(path.startsWith("/api/results/") ? ["department" as const] : []),
    ...(path.startsWith("/api/payments/") ? ["finance" as const] : [])];
  if (
    method === "POST" &&
    /^\/api\/payments\/[^/]+\/(?:order|verify)$/.test(path)
  ) return ["candidate", "controller"];

  if (method === "POST" && /^\/api\/admit-cards\/[^/]+\/generate$/.test(path)) {
    return ["candidate", "controller"];
  }
  if (
    method === "POST" &&
    (path === "/api/admit-cards/photograph" || path === "/api/objections")
  ) return ["candidate", "controller"];
  if (method === "POST" && /^\/api\/payments\/[^/]+\/callback$/.test(path)) {
    return ["finance", "controller"];
  }
  if (method === "POST" && /^\/api\/objections\/[^/]+\/decide$/.test(path)) {
    return ["finance", "controller"];
  }
  if (method === "GET" && path === "/api/merit") return ["controller", "department"];
  if (method === "POST" && path === "/api/departments/notify") return ["controller", "department"];
  if (method === "GET" && /^\/api\/admit-cards\/[^/]+\/pdf$/.test(path)) {
    return ["candidate", "controller"];
  }

  const controllerOnly: Array<[string, RegExp]> = [
    ["POST", /^\/api\/jobs\/(?:admit-cards|scoring)$/],
    ["GET", /^\/api\/jobs\/[^/]+\/[^/]+$/],
    ["POST", /^\/api\/centres$/],
    ["POST", /^\/api\/allocate$/],
    ["POST", /^\/api\/centres\/[^/]+\/cancel$/],
    ["GET", /^\/api\/scans\/batches\/[^/]+$/],
    ["POST", /^\/api\/scans\/batches$/],
    ["POST", /^\/api\/attendance\/reconcile$/],
    ["GET", /^\/api\/sheets\/review-queue$/],
    ["GET", /^\/api\/sheets\/[^/]+\/image$/],
    ["POST", /^\/api\/scans\/ocr$/],
    ["POST", /^\/api\/sheets\/upload$/],
    ["POST", /^\/api\/sheets\/[^/]+\/review$/],
    ["POST", /^\/api\/answer-keys$/],
    ["POST", /^\/api\/normalization-versions$/],
    ["POST", /^\/api\/score$/],
    ["POST", /^\/api\/results\/(?:schedule|publish|revise)$/],
    ["POST", /^\/api\/results\/read-model\/rebuild$/],
    ["POST", /^\/api\/notifications\/sms$/],
    ["GET", /^\/api\/trace\/[^/]+$/],
    ["GET", /^\/api\/events$/]
  ];
  return controllerOnly.some(([allowedMethod, pattern]) =>
    allowedMethod === method && pattern.test(path)
  ) ? ["controller"] : undefined;
}

export class AuthService {
  private readonly users = new Map<string, StoredUser>();
  private readonly loginAttempts = new Map<string, number[]>();
  private readonly sourceAttempts = new Map<string, number[]>();
  private readonly tokenSecret: Buffer;

  constructor(users: ConfiguredUser[], tokenSecret: string) {
    if (Buffer.byteLength(tokenSecret.trim()) < 32) {
      throw new Error("AUTH_TOKEN_SECRET must contain at least 32 bytes");
    }
    this.tokenSecret = Buffer.from(tokenSecret);
    for (const user of users) {
      const salt = randomBytes(16);
      this.users.set(user.username, {
        ...user,
        salt,
        passwordKey: scryptSync(user.password, salt, PASSWORD_KEY_LENGTH)
      });
    }
  }

  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): AuthService {
    const secret = environment.AUTH_TOKEN_SECRET;
    const rawUsers = environment.AUTH_USERS;
    if (!secret || !rawUsers) {
      throw new Error("AUTH_TOKEN_SECRET and AUTH_USERS must be configured before starting the API");
    }
    return new AuthService(parseUsers(rawUsers), secret);
  }

  async login(
    username: unknown,
    password: unknown,
    remoteAddress: string
  ): Promise<{ token: string; user: AuthenticatedUser } | RateLimitedLogin | undefined> {
    const accountKey = typeof username === "string" ? username.toLowerCase() : "";
    const attemptKey = `${remoteAddress}:${accountKey}`;
    const now = Date.now();
    if (this.loginAttempts.size >= MAX_TRACKED_LOGIN_KEYS || this.sourceAttempts.size >= MAX_TRACKED_LOGIN_KEYS) {
      this.pruneExpiredAttempts(now);
    }
    if (
      (this.loginAttempts.size >= MAX_TRACKED_LOGIN_KEYS && !this.loginAttempts.has(attemptKey)) ||
      (this.sourceAttempts.size >= MAX_TRACKED_LOGIN_KEYS && !this.sourceAttempts.has(remoteAddress))
    ) return { rateLimited: true };

    const sourceAttempts = (this.sourceAttempts.get(remoteAddress) || [])
      .filter(timestamp => timestamp > now - LOGIN_WINDOW_MS);
    if (sourceAttempts.length >= MAX_SOURCE_ATTEMPTS) {
      this.sourceAttempts.set(remoteAddress, sourceAttempts);
      return { rateLimited: true };
    }
    sourceAttempts.push(now);
    this.sourceAttempts.set(remoteAddress, sourceAttempts);

    const attempts = (this.loginAttempts.get(attemptKey) || [])
      .filter(timestamp => timestamp > now - LOGIN_WINDOW_MS);
    if (attempts.length >= MAX_LOGIN_ATTEMPTS) {
      this.loginAttempts.set(attemptKey, attempts);
      return { rateLimited: true };
    }
    attempts.push(now);
    this.loginAttempts.set(attemptKey, attempts);

    const user = typeof username === "string" ? this.users.get(username) : undefined;
    const suppliedPassword = typeof password === "string" ? password : "";
    const stored = user ?? this.users.values().next().value;
    if (!stored) return undefined;
    const suppliedKey = await derivePasswordKey(suppliedPassword, stored.salt);
    if (!user || !timingSafeEqual(suppliedKey, stored.passwordKey)) return undefined;

    this.loginAttempts.delete(attemptKey);
    const expiresAt = Math.floor(now / 1000) + TOKEN_LIFETIME_SECONDS;
    const claims: TokenClaims = {
      sub: user.username,
      role: user.role,
      applicantId: user.applicantId,
      exp: expiresAt
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = createHmac("sha256", this.tokenSecret).update(payload).digest("base64url");
    return {
      token: `${payload}.${signature}`,
      user: {
        username: user.username,
        role: user.role,
        applicantId: user.applicantId,
        expiresAt
      }
    };
  }

  authenticate(token: string | undefined): AuthenticatedUser | undefined {
    if (!token || token.length > 4096) return undefined;
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined) return undefined;
    const expected = createHmac("sha256", this.tokenSecret).update(payload).digest();
    let received: Buffer;
    try {
      received = Buffer.from(signature, "base64url");
    } catch {
      return undefined;
    }
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return undefined;

    let claims: unknown;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return undefined;
    const tokenClaims = claims as Partial<TokenClaims>;
    const user = typeof tokenClaims.sub === "string" ? this.users.get(tokenClaims.sub) : undefined;
    if (
      !user || tokenClaims.role !== user.role ||
      tokenClaims.applicantId !== user.applicantId ||
      !Number.isInteger(tokenClaims.exp) || Number(tokenClaims.exp) <= Math.floor(Date.now() / 1000)
    ) return undefined;
    return {
      username: user.username,
      role: user.role,
      applicantId: user.applicantId,
      expiresAt: Number(tokenClaims.exp)
    };
  }

  private pruneExpiredAttempts(now: number): void {
    const cutoff = now - LOGIN_WINDOW_MS;
    for (const [key, attempts] of this.loginAttempts) {
      const recent = attempts.filter(timestamp => timestamp > cutoff);
      if (recent.length) this.loginAttempts.set(key, recent);
      else this.loginAttempts.delete(key);
    }
    for (const [address, attempts] of this.sourceAttempts) {
      const recent = attempts.filter(timestamp => timestamp > cutoff);
      if (recent.length) this.sourceAttempts.set(address, recent);
      else this.sourceAttempts.delete(address);
    }
  }

  middleware(): RequestHandler {
    return (request, response, next) => {
      if (isPublicRequest(request.method, request.path)) return next();
      const token = request.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
      const user = this.authenticate(token);
      if (!user) return response.status(401).json({ error: "authentication required" });

      const allowedRoles = rolesForRequest(request.method, request.path);
      if (!allowedRoles || !allowedRoles.includes(user.role)) {
        return response.status(403).json({ error: "insufficient role permissions" });
      }
      if (user.role === "candidate") {
        const applicantId = candidateIdForRequest(request, request.path);
        if (!applicantId || applicantId !== user.applicantId) {
          return response.status(403).json({ error: "candidate access is limited to the authenticated applicant" });
        }
      }
      response.locals.authenticatedUser = user;
      next();
    };
  }
}
