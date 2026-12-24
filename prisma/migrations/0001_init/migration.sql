-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "links" (
    "slug" VARCHAR(32) NOT NULL,
    "url" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clicks" BIGINT NOT NULL DEFAULT 0,
    "last_clicked_at" TIMESTAMPTZ(3),

    CONSTRAINT "links_pkey" PRIMARY KEY ("slug")
);

-- CreateTable
CREATE TABLE "clicks_by_day" (
    "slug" VARCHAR(32) NOT NULL,
    "day" DATE NOT NULL,
    "count" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "clicks_by_day_pkey" PRIMARY KEY ("slug","day")
);

-- CreateIndex
CREATE INDEX "links_created_at_slug_idx" ON "links"("created_at" DESC, "slug" ASC);

-- AddForeignKey
ALTER TABLE "clicks_by_day" ADD CONSTRAINT "clicks_by_day_slug_fkey" FOREIGN KEY ("slug") REFERENCES "links"("slug") ON DELETE CASCADE ON UPDATE CASCADE;

-- EnableRLS
-- No policies on purpose: Supabase's anon and authenticated roles get nothing.
-- The app connects as the table owner, which bypasses RLS.
ALTER TABLE "links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "clicks_by_day" ENABLE ROW LEVEL SECURITY;
