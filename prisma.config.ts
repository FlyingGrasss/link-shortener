import { defineConfig } from "prisma/config";

// Migrations need the direct (session) connection. There is deliberately no
// fallback to DATABASE_URL, which points at the transaction pooler.
// `prisma generate` and `prisma validate` work without it.
const directUrl = process.env.DIRECT_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  ...(directUrl ? { datasource: { url: directUrl } } : {}),
});
