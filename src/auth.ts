/**
 * Bearer-token auth over the JWT the app mints at /api/sync-token.
 *
 * The sync server shares the same `JWT_SECRET` the app signs with,
 * so we can verify tokens locally without a round-trip. Tokens
 * carry the user id in the `id` claim.
 *
 * For the spike we only need the user id; we don't need to check
 * the user is still active or has a specific role.
 */

import type { Context, Next } from "hono";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  // Fail loud at boot — running without a secret means any client
  // could forge a token and write to any user's DB.
  // eslint-disable-next-line no-console
  console.error(
    "FATAL: JWT_SECRET env var is required (must match the app's).",
  );
  process.exit(1);
}

export interface AuthedContext extends Context {
  get(key: "userId"): string;
}

export async function authMiddleware(ctx: Context, next: Next) {
  const header = ctx.req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    return ctx.json({ error: "Missing bearer token" }, 401);
  }
  const token = header.slice("Bearer ".length);
  try {
    const decoded = jwt.verify(token, JWT_SECRET as string) as {
      id?: number | string;
    };
    if (decoded?.id == null) {
      return ctx.json({ error: "Token missing user id" }, 401);
    }
    ctx.set("userId", String(decoded.id));
    return next();
  } catch (err) {
    return ctx.json(
      { error: "Invalid token", detail: (err as Error).message },
      401,
    );
  }
}
