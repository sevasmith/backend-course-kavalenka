# Backend Template

NestJS backend project template. HTTP kernel is **Fastify** (`@nestjs/platform-fastify`), not Express — use Fastify plugins and types (`NestFastifyApplication`, `app.register(...)`) in `src/main.ts`. Compression (`@fastify/compress`) and cookies (`@fastify/cookie`) are already registered.

## First Setup

1. Install the packages: `npm ci`
2. Create the settings file: `cp .env.example .env`
3. Fill in the empty keys in `.env`. Each one is its own random value from `openssl rand -base64 32`:
   - `REGISTRATION_CHALLENGE_HMAC_KEY`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `LOGIN_CHALLENGE_HMAC_KEY`, `AUDIT_LOG_HMAC_KEY`, `EMAIL_CHANGE_HMAC_KEY`, `DELETION_CHALLENGE_HMAC_KEY`
   - `USER_LIST_CURSOR_HMAC_KEYS={"k1":"<key>"}` and `TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS={"h1":"<key>"}`
4. Create the folder for saved files: `mkdir storage`. The app doesn't create it: a missing folder may be a disk that is not mounted. Without it, photo uploads answer `503` and `save=true` files are not saved.
5. Start PostgreSQL and Mailpit (test emails, at `http://localhost:8025`): `docker compose up -d`
6. Start the app: `npm run start:dev`. It applies the migrations itself (`POSTGRES_MIGRATIONS_RUN=true`).
7. Create the first admin. Until then `/health` answers `503`.
   - Register a user with `POST /auth/register`.
   - Put the `id` from the answer into `RBAC_BOOTSTRAP_ADMIN_USER_ID` in `.env` (remove the `#` before it).
   - Restart the app and log in.

## Scripts

```bash
npm run start:dev    # Development with hot reload
npm run start:prod   # Production
npm run build        # Build
npm run lint         # Lint & fix
npm run test         # Unit tests
npm run test:e2e     # E2E tests
```

## Project Structure

```
src/
├── core/
│   ├── config/      # App configuration (env variables)
│   ├── database/    # TypeORM + PostgreSQL connection
│   ├── health/      # Health check endpoints
│   ├── logging/     # Request id in every log line (nestjs-cls)
│   └── app/         # Root module
├── database/        # TypeORM CLI data-source and migrations
├── modules/         # Feature modules
└── main.ts          # Entry point
```

## Database

PostgreSQL and TypeORM are already wired in. Use them for new modules — no extra setup.

- **Local Postgres:** `docker compose up -d` (image and credentials from `.env` / `.env.example`)
- **Connection:** `DatabaseModule` (`src/core/database`) is imported in `AppModule`
- **Entities:** any `*.entity.ts` under `src/` is auto-loaded
- **Repositories:** `TypeOrmModule.forFeature([YourEntity])` in a feature module, then `@InjectRepository(YourEntity)`
- **Transactions:** `@Transactional()` from `typeorm-transactional` (context is initialized in `main.ts`)
- **Schema:** migrations in `src/database/migrations/`. `POSTGRES_SYNCHRONIZE` is `false` by default — do not rely on auto-sync

```bash
npm run migration:generate   # Generate from entity changes
npm run migration:run        # Apply pending migrations
npm run migration:revert     # Roll back the last migration
npm run migration:show       # List applied / pending
```

CLI uses `src/database/data-source.ts`. At runtime, Nest uses the DataSource from `DatabaseModule`. If `POSTGRES_MIGRATIONS_RUN=true`, pending migrations also run on app start.

The database user must own the database, or have the `CREATE` right on it: the app creates the extensions `uuid-ossp` and `pg_trgm` (search in the user list).

## Configuration

`.env.example` explains every variable. These are easy to get wrong:

- **`PUBLIC_API_BASE_URL`:** open the API at this address. The CSRF check compares the browser's `Origin` with it, so changes sent from a page at another address (even `127.0.0.1` instead of `localhost`) get `403 csrf_rejected`. A frontend on another origin must be in `TRUSTED_ORIGINS` and send `X-CSRF-Protection: 1`.
- **`HOST`:** the app listens only on `localhost` by default. In a container or on a server set `HOST=0.0.0.0`, or nothing outside can connect.
- **`TRUST_PROXY`:** set it to the address of the load balancer when the app runs behind one. Without it all clients share the balancer's IP, and so one rate limit.
- **Several instances:** use the same keys everywhere. `AUDIT_LOG_HMAC_KEY` also hashes the rate-limit counters, so with different values each instance counts alone.
- **`TRANSFORMATION_WORKER_POOL_SIZE` and `TRANSFORMATION_WORKER_MAX_HEAP_MB`:** in the worst case the conversions use about the first times the second, by default 2 × 4 GiB, plus the app itself. With less memory, lower the pool first. A lower heap limit refuses some valid YAML files with `413`. The limit covers JavaScript memory only, not the memory `sharp` uses for images.
- **`TRANSFORMATION_SAVE_PENDING_DIR`:** on the instance's own disk. Each instance saves only the files in its own folder.
- **`NODE_ENV=production`:** no API docs, and the app doesn't start with `STORAGE_DRIVER=local`, an `http` `PUBLIC_API_BASE_URL` or `POSTGRES_SYNCHRONIZE=true`. Otherwise Swagger UI is at `/docs` and the JSON at `/docs-json`.

## Libraries

| Purpose       | Library                  |
|---------------|--------------------------|
| HTTP          | Fastify (`@nestjs/platform-fastify`) |
| Validation    | Joi                      |
| ORM           | TypeORM (`@nestjs/typeorm`) |
| Database      | PostgreSQL (`pg`)        |

## Core Modules

| Purpose       | Module           |
|---------------|-----------------|
| Configuration | `ConfigModule`  |
| Database      | `DatabaseModule` |
| Health Check  | `HealthModule`  |

## Adding a Module

```bash
nest generate module <name>
nest generate controller <name>
nest generate service <name>
```

## Code Style

- Use `@` aliases for imports (e.g., `@config/config.service`)
- Run `npm run format` before committing
- Follow NestJS module pattern
