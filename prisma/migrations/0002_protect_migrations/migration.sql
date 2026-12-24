-- Supabase grants its API roles access to new tables in "public". RLS already
-- blocks them on the app tables; this also covers Prisma's own table and removes
-- the grants. The guards keep it working on plain Postgres, where these roles
-- do not exist, and in shadow databases without "_prisma_migrations".
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    ALTER TABLE public._prisma_migrations ENABLE ROW LEVEL SECURITY;
  END IF;
END
$$;

DO $$
DECLARE
  api_role text;
BEGIN
  FOR api_role IN
    SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
  LOOP
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.links, public.clicks_by_day FROM %I', api_role);
    IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public._prisma_migrations FROM %I', api_role);
    END IF;
  END LOOP;
END
$$;
