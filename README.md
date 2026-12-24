# kisa

Small URL shortener: Express 5, TypeScript, Prisma 7 and Supabase Postgres, with server-rendered pages. It runs on Vercel as a single function.

## Local setup

Needs Node.js 26 and pnpm.

```bash
pnpm install
cp .env.example .env   # then fill it in
pnpm prisma generate
pnpm db:migrate        # needs DIRECT_URL in the shell, see Migrations
pnpm dev
```

Open http://localhost:4200.

| Script | Purpose |
| --- | --- |
| `pnpm dev` | Local server with reload |
| `pnpm start` | Local server without reload |
| `pnpm build` | Generate the Prisma client and typecheck; this is the Vercel build |
| `pnpm typecheck` | TypeScript only |
| `pnpm smoke` | HTTP checks |
| `pnpm db:migrate` | Apply pending migrations through `DIRECT_URL` |
| `pnpm db:check` | Test the real queries against `TEST_DATABASE_URL` |

`src/index.ts` is the Vercel entry and never listens. `src/local.ts` is the local server and loads `.env`.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | Supabase transaction pooler, port 6543 |
| `BASE_URL` | production | Public origin without a path, such as `https://kisa.example.com` |
| `ADMIN_TOKEN` | production | At least 24 characters; protects the link list |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | to create links | Shared rate limit store |
| `RATE_LIMIT_IP_KEY` | to create links | Random secret used to hash client IPs |
| `DIRECT_URL` | operator only | Direct or session connection, port 5432; never set it on Vercel |
| `TEST_DATABASE_URL` | `db:check` only | Migrated database to test against |
| `OWN_HOSTS` | no | Other domains that serve this app, comma separated, without `https://` |
| `PORT` | no | Local port, default 4200 |
| `HOST` | no | Local bind address, default `127.0.0.1`; `0.0.0.0` exposes the server to your network |

Without the Upstash variables and the IP key, creating links answers `503`. Everything else works.

Links to the app's own domains are refused, both when they are created and when they are followed. That covers `BASE_URL` with and without `www`, the project's standard `vercel.app` domains and everything in `OWN_HOSTS`. Custom Vercel aliases, and aliases that Vercel truncates because the branch name is too long, are not recognised automatically, so list them in `OWN_HOSTS`.

Remote database connections always verify the TLS certificate. Supabase's public root CA is included in `src/db.ts` because Node does not trust it by default. `sslmode` in `DATABASE_URL` is ignored.

## API

The list examples read `ADMIN_TOKEN` from the shell, not from `.env`, so set it there first.

Errors look like `{ "error": "invalid_url", "message": "..." }`.

### Create a link

```bash
curl -X POST http://localhost:4200/api/links \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com/long/path","slug":"my-link"}'
```

```powershell
$body = @{ url = "https://example.com/long/path"; slug = "my-link" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://localhost:4200/api/links" -ContentType "application/json" -Body $body
```

Returns `201` with `{ "slug": "my-link", "shortUrl": "http://localhost:4200/my-link", "deleteKey": "..." }`. `slug` is optional: 3 to 32 letters, digits, `-` or `_`. A taken slug returns `409`, and too many requests return `429` with `Retry-After`.

`deleteKey` is sent only this once, and the database stores just its SHA-256 hash. Keep it secret: whoever has it can delete the link.

### Delete a link

```bash
curl -i -X DELETE http://localhost:4200/api/links/my-link \
  -H "X-Delete-Key: $DELETE_KEY"
```

```powershell
$created = Invoke-RestMethod -Method Post -Uri "http://localhost:4200/api/links" -ContentType "application/json" -Body $body
Invoke-RestMethod -Method Delete -Uri "http://localhost:4200/api/links/$($created.slug)" -Headers @{ "X-Delete-Key" = $created.deleteKey }
```

Returns `204`. The link stops working, its daily stats are deleted with it, and the slug becomes available again. A missing or wrong key, an unknown slug and a link created before delete keys existed all return the same `404`. The key is only read from the header, never from the URL.

There are no accounts. The landing page keeps each key in the browser's `localStorage` and lists those links with a delete button, so a link can only be deleted there from the browser that created it. Clearing browser data, private windows and other devices lose that ability, and a lost key cannot be recovered. The operator can still [take a link down](#take-down-a-bad-link).

### List links

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" "http://localhost:4200/api/links?limit=50"
```

```powershell
$env:ADMIN_TOKEN = "..."
Invoke-RestMethod -Uri "http://localhost:4200/api/links?limit=50" -Headers @{ Authorization = "Bearer $env:ADMIN_TOKEN" }
Remove-Item Env:ADMIN_TOKEN
```

```json
{
  "links": [
    {
      "slug": "my-link",
      "url": "https://example.com/long/path",
      "clicks": 3,
      "createdAt": "2026-12-24T08:12:08.015Z",
      "lastClickedAt": null
    }
  ],
  "nextCursor": "..."
}
```

Newest first. `limit` is 1 to 100, default 50. Pass `nextCursor` back as `?cursor=...` for the next page; `null` means the last page.

### Follow a link and see its stats

`GET /my-link` redirects with `302`. `GET /my-link+` shows total clicks and the last 14 UTC days.

Clicks count `GET` redirect requests, not unique people: repeat visits and bots count too. `HEAD` requests and browser prefetches are redirected without being counted.

Database queries time out in the app after 5 seconds, but Postgres may still finish and commit them. After a `503`, a link may already exist or a click may already be counted, so check before you retry with the same slug. A link created that way has no known delete key.

## Migrations

Migrations live in `prisma/migrations` and are applied by hand, not by the Vercel build. Prisma reads `DIRECT_URL` from the shell, not from `.env`, and never falls back to `DATABASE_URL`.

```powershell
$env:DIRECT_URL = "postgresql://..."
pnpm db:migrate
Remove-Item Env:DIRECT_URL
```

`db.PROJECT_REF.supabase.co` may need IPv6. If it is unreachable, use the session pooler on port 5432.

`prisma migrate diff` also needs `DIRECT_URL`. Without it, Prisma 7.10.1 prints nothing and still exits 0.

Both tables and Prisma's `_prisma_migrations` have row level security enabled with no policies, and Supabase's `anon` and `authenticated` roles have no privileges on them. The app must connect as the role that ran the migrations. The database time zone must stay UTC, which is the Supabase default.

## Deploy

1. Import the repository in Vercel and set the runtime variables. Also set `ENABLE_EXPERIMENTAL_COREPACK=1` so that the build uses the pnpm version pinned in `package.json`.
2. Apply new migrations with `pnpm db:migrate`.
3. Push to the production branch. Vercel builds and deploys it to `fra1`.

Give previews their own `DATABASE_URL`, or they will write to the production database.

## Roll back

Use Instant Rollback in the Vercel dashboard, or revert the commit and push. This does not undo migrations, so keep each migration compatible with the previous release and fix schema mistakes with a new migration.

## Take down a bad link

Run this in the Supabase SQL editor:

```sql
DELETE FROM links WHERE slug = 'bad-slug';
```

The link stops working immediately and its daily stats are deleted with it. The slug becomes available again. To keep it blocked, point it at a safe page instead:

```sql
UPDATE links SET url = 'https://example.com/removed' WHERE slug = 'bad-slug';
```
