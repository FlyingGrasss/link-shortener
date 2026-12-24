-- AlterTable
-- Nullable on purpose: the previous release keeps inserting without it, and
-- links without a hash can never be deleted with a key.
ALTER TABLE "links" ADD COLUMN "delete_key_hash" VARCHAR(64);
