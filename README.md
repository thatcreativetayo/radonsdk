# Radon

A provider-agnostic, database-agnostic authentication **engine**. Radon owns the
security logic — one-time code generation, expiry, rate limiting, single-use
invalidation, merge-by-email account linking, and sessions — and delegates all
persistence to a small **adapter** contract. Bring your own database.

> This package is the **engine + adapter contract + database adapters** only.
> Auth *providers* (email code, OAuth, magic link, …) are built on top of these
> primitives and ship separately.

- **Dual CJS + ESM**, fully typed.
- **7 database adapters**, each a separate import so you only pull in the driver
  you use: MongoDB, PostgreSQL, MySQL, Prisma, Supabase, Firebase/Firestore,
  SQLite. Plus an in-memory adapter for tests.
- **Secrets never hit your database in plaintext.** Codes and session tokens are
  SHA-256 hashed by the engine before storage and compared in constant time.

---

## Install

```bash
npm install radon
# then install ONLY the driver for your database:
npm install pg                      # PostgreSQL
npm install mysql2                  # MySQL
npm install mongoose                # MongoDB
npm install better-sqlite3          # SQLite
npm install @supabase/supabase-js   # Supabase
npm install firebase-admin          # Firebase / Firestore
# Prisma: use your existing @prisma/client
```

## Quick start

```ts
import { createRadon } from "radon";
import { PostgresAdapter } from "radon/adapters/postgres";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const radon = createRadon({ adapter: new PostgresAdapter(pool) });

await radon.init(); // creates tables (adapters that support DDL)

// 1. Issue a one-time code (deliver `code` to the user however you like)
const { code, expiresAt } = await radon.issueCode({ identifier: "user@example.com" });

// 2. Verify it (single-use, rate-limited, attempt-locked)
const { identifier } = await radon.verifyCode({ identifier: "user@example.com", code });

// 3. Resolve to a user (merge-by-email across providers) and open a session
const { user } = await radon.resolveUser({
  email: identifier,
  provider: "email",
  providerAccountId: identifier,
});
const { token } = await radon.createSession({ userId: user.id });

// later: authenticate a request
const { user: current } = await radon.verifySession(token);
```

---

## Engine API

| Method | Purpose |
| --- | --- |
| `issueCode({ identifier, purpose?, metadata? })` | Generate a code, enforce the rate limit, retire prior codes. Returns the plaintext `code` **once**. |
| `verifyCode({ identifier, code, purpose? })` | Verify + consume (single-use). Throws typed errors on expiry / wrong / locked. |
| `resolveUser({ email?, emailVerified?, provider, providerAccountId, … })` | Find-or-create-or-merge a user. The merge-by-email pattern. |
| `getUser(id)` | Fetch a user or throw `UserNotFoundError`. |
| `createSession({ userId, ttlMs?, metadata? })` | Open a session. Returns the plaintext `token` **once**. |
| `verifySession(token)` | Validate a token → `{ session, user }`. Deletes expired/orphaned sessions lazily. |
| `revokeSession(token)` / `revokeUserSessions(userId)` | Log out one / all sessions. |
| `cleanup()` | Delete expired codes and sessions. Run periodically. |
| `init()` / `close()` | Delegate to the adapter's optional lifecycle hooks. |

### Configuration (all optional except `adapter`)

```ts
createRadon({
  adapter,                       // required
  code: {
    length: 6,                   // default 6
    charset: "numeric",          // "numeric" | "alphanumeric" | "alphabetic"
    alphabet: undefined,         // explicit alphabet overrides charset
    ttlMs: 10 * 60 * 1000,       // default 10 minutes
    maxAttempts: 5,              // wrong guesses before lockout
  },
  rateLimit: {
    maxPerWindow: 3,             // default 3 issuances…
    windowMs: 10 * 60 * 1000,    // …per identifier per 10 minutes
  },
  session: {
    ttlMs: 30 * 24 * 60 * 60 * 1000, // default 30 days
    tokenBytes: 32,              // token entropy
  },
  hasher,                        // override SHA-256 if desired
  now: () => new Date(),         // injectable clock (testing)
});
```

### Typed errors

All extend `RadonError` and carry a stable `.code`:
`RateLimitError` (`.retryAfterMs`), `CodeNotFoundError`, `CodeExpiredError`,
`CodeInvalidError` (`.attemptsRemaining`), `MaxAttemptsError`,
`SessionNotFoundError`, `SessionExpiredError`, `UserNotFoundError`,
`InvalidConfigError`.

---

## The adapter contract

Any storage backend implements `RadonAdapter`. The design in three rules:

1. **Adapters are dumb persistence.** All security logic (generation, hashing,
   constant-time compare, expiry, rate-limit decisions) lives in the engine.
   Adapters store and fetch opaque records — they never see plaintext codes or
   tokens, and never generate randomness.
2. **The contract exposes behavior, not layout.** A document store may embed
   data; a relational store may use a join table. The engine can't tell.
3. **No cross-entity transactions are required.** The engine orders writes so
   each is safe alone — which is why REST backends (Firestore, Supabase) can
   implement it without native transactions.

```ts
interface RadonAdapter {
  init?(): Promise<void>;
  close?(): Promise<void>;

  // Users
  findUserById(id): Promise<RadonUser | null>;
  findUserByEmail(email): Promise<RadonUser | null>;
  findUserByProvider(provider, providerAccountId): Promise<RadonUser | null>;
  createUser(data): Promise<RadonUser>;
  updateUser(id, patch): Promise<RadonUser>;

  // Identities (account linking → powers merge-by-email)
  linkIdentity(data): Promise<RadonIdentity>;
  listIdentities(userId): Promise<RadonIdentity[]>;

  // One-time codes
  createOneTimeCode(data): Promise<RadonOneTimeCode>;
  findActiveOneTimeCode(identifier, purpose): Promise<RadonOneTimeCode | null>;
  updateOneTimeCode(id, patch): Promise<RadonOneTimeCode | null>;
  invalidateOneTimeCodes(identifier, purpose): Promise<void>;
  countOneTimeCodes(identifier, purpose, since): Promise<number>;
  deleteExpiredOneTimeCodes(now): Promise<number>;

  // Sessions
  createSession(data): Promise<RadonSession>;
  findSessionByTokenHash(tokenHash): Promise<RadonSession | null>;
  deleteSession(tokenHash): Promise<void>;
  deleteUserSessions(userId): Promise<void>;
  deleteExpiredSessions(now): Promise<number>;
}
```

**Contract notes for implementers**

- `createOneTimeCode` receives an engine-stamped `createdAt`. **Persist it
  verbatim** — do not substitute `NOW()`. Rate limiting compares it against a
  window boundary computed from the engine's single clock, so a database clock
  must not enter the picture.
- `findActiveOneTimeCode` returns the most recent **unconsumed** code, **even if
  expired** — the engine decides expiry so it can raise a distinct
  `CodeExpiredError`. Do not filter by expiry.
- Every `id` is an opaque string. Adapters may use any id strategy; the bundled
  adapters generate UUIDs so behavior is identical across databases.
- Return `null` / `[]` / `0` for "not found" — never throw for absence. Throw
  only on real I/O errors.

### Why identities?

`resolveUser` implements **merge-by-email**:

1. Match by `(provider, providerAccountId)` → return that user.
2. Else, if a **verified** email matches an existing user → link this new
   identity onto them (the merge) and promote `emailVerified`.
3. Else → create a new user + identity.

So one user can own many provider identities (Google, GitHub, email code, …),
and signing in with a new provider that shares a verified email unifies them
instead of creating a duplicate.

---

## Adapters

Every adapter takes an **already-instantiated client** — Radon never opens
connections or manages credentials itself.

### In-memory (`radon/adapters/memory`)

Reference implementation and test backend. Not for production.

```ts
import { MemoryAdapter } from "radon/adapters/memory";
const radon = createRadon({ adapter: new MemoryAdapter() });
```

### PostgreSQL (`radon/adapters/postgres`)

```ts
import { PostgresAdapter } from "radon/adapters/postgres";
import { Pool } from "pg";
const adapter = new PostgresAdapter(new Pool({ connectionString: DB_URL }), {
  tablePrefix: "radon_", // optional
});
await adapter.init(); // creates tables if absent
```

### MySQL (`radon/adapters/mysql`)

```ts
import { MysqlAdapter } from "radon/adapters/mysql";
import { createPool } from "mysql2/promise";
const adapter = new MysqlAdapter(createPool({ uri: DB_URL }));
await adapter.init();
```

### SQLite (`radon/adapters/sqlite`)

```ts
import { SqliteAdapter } from "radon/adapters/sqlite";
import Database from "better-sqlite3";
const adapter = new SqliteAdapter(new Database("auth.db"));
await adapter.init();
```

`init()` on the SQL adapters creates four tables (`radon_users`,
`radon_identities`, `radon_codes`, `radon_sessions`; prefix configurable) with
appropriate indexes.

### MongoDB (`radon/adapters/mongo`)

```ts
import { MongoAdapter } from "radon/adapters/mongo";
import mongoose from "mongoose";
const conn = await mongoose.createConnection(MONGO_URL).asPromise();
const adapter = new MongoAdapter(conn, { collectionPrefix: "radon_" });
await adapter.init(); // builds indexes (recommended)
```

### Supabase (`radon/adapters/supabase`)

Use a **service-role** client on the server so row-level security doesn't block
these operations. There is no `init()` (PostgREST can't run DDL) — create the
tables with the SQL below or a migration.

```ts
import { SupabaseAdapter } from "radon/adapters/supabase";
import { createClient } from "@supabase/supabase-js";
const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const adapter = new SupabaseAdapter(client);
```

<details><summary>Required SQL</summary>

```sql
create table radon_users (
  id text primary key,
  email text,
  email_verified boolean not null default false,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create unique index radon_users_email_idx on radon_users (lower(email)) where email is not null;

create table radon_identities (
  id text primary key,
  user_id text not null,
  provider text not null,
  provider_account_id text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null
);
create unique index radon_identities_provider_idx on radon_identities (provider, provider_account_id);
create index radon_identities_user_idx on radon_identities (user_id);

create table radon_codes (
  id text primary key,
  identifier text not null,
  code_hash text not null,
  purpose text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  consumed_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null
);
create index radon_codes_lookup_idx on radon_codes (identifier, purpose, consumed_at, created_at desc);

create table radon_sessions (
  id text primary key,
  user_id text not null,
  token_hash text not null unique,
  expires_at timestamptz not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null
);
create index radon_sessions_user_idx on radon_sessions (user_id);
```
</details>

### Prisma (`radon/adapters/prisma`)

Works with **any** datasource your Prisma schema targets. Pass your generated
client; Prisma owns the schema, so there's no `init()` — run `prisma migrate`.

```ts
import { PrismaAdapter } from "radon/adapters/prisma";
import { PrismaClient } from "@prisma/client";
const adapter = new PrismaAdapter(new PrismaClient());
```

<details><summary>Required models (schema.prisma)</summary>

```prisma
model RadonUser {
  id            String   @id
  email         String?  @unique
  emailVerified Boolean  @default(false)
  metadata      Json
  createdAt     DateTime
  updatedAt     DateTime
}

model RadonIdentity {
  id                String   @id
  userId            String
  provider          String
  providerAccountId String
  metadata          Json
  createdAt         DateTime
  @@unique([provider, providerAccountId])
  @@index([userId])
}

model RadonOneTimeCode {
  id         String    @id
  identifier String
  codeHash   String
  purpose    String
  expiresAt  DateTime
  attempts   Int       @default(0)
  consumedAt DateTime?
  metadata   Json
  createdAt  DateTime
  @@index([identifier, purpose, consumedAt, createdAt])
}

model RadonSession {
  id        String   @id
  userId    String
  tokenHash String   @unique
  expiresAt DateTime
  metadata  Json
  createdAt DateTime
  @@index([userId])
}
```
</details>

### Firebase / Firestore (`radon/adapters/firebase`)

Pass a `Firestore` instance. Schemaless — no `init()`. The one-time-code and
count queries use `where(...) + orderBy("createdAt")`, which Firestore may ask
you to back with a composite index the first time (follow the link in the
error).

```ts
import { FirebaseAdapter } from "radon/adapters/firebase";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

initializeApp({ credential: cert(serviceAccount) });
const adapter = new FirebaseAdapter(getFirestore());
```

---

## Entities

```ts
RadonUser        { id, email, emailVerified, metadata, createdAt, updatedAt }
RadonIdentity    { id, userId, provider, providerAccountId, metadata, createdAt }
RadonOneTimeCode { id, identifier, codeHash, purpose, expiresAt, attempts, consumedAt, metadata, createdAt }
RadonSession     { id, userId, tokenHash, expiresAt, metadata, createdAt }
```

## License

MIT
