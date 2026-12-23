-- The catalog's genre filter reads "AnimeGenre" by genre (a seq scan without
-- this index), and the purge reads answered "RemoteRequest" rows by age.
-- "Episode_animeId_number_idx" duplicated the unique index on the same
-- columns, "Episode_animeId_number_key", which stays.
--
-- The indexes are created before the drop, and every lock waits at most 5 s:
-- behind a long transaction the migration fails and is retried instead of
-- queueing every reader of these tables behind it. Prisma sends the file
-- outside a transaction block (SET LOCAL alone warns and does nothing), so
-- the file opens its own: the timeout applies and a failure leaves nothing.
--
-- Down (revert by hand, then delete this migration's row from
-- "_prisma_migrations"):
--   CREATE INDEX "Episode_animeId_number_idx" ON "Episode"("animeId", "number");
--   DROP INDEX "RemoteRequest_status_createdAt_idx";
--   DROP INDEX "AnimeGenre_genreId_animeId_idx";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE INDEX "AnimeGenre_genreId_animeId_idx" ON "AnimeGenre"("genreId", "animeId");

-- CreateIndex
CREATE INDEX "RemoteRequest_status_createdAt_idx" ON "RemoteRequest"("status", "createdAt");

-- DropIndex
DROP INDEX "Episode_animeId_number_idx";

COMMIT;
