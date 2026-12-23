-- The catalog's genre filter reads "AnimeGenre" by genre (a seq scan without
-- this index), and the purge reads answered "RemoteRequest" rows by age.
-- "Episode_animeId_number_idx" duplicated the unique index on the same
-- columns, "Episode_animeId_number_key", which stays.
--
-- Each lock waits at most 5 s, so behind a long transaction the migration
-- fails instead of queueing every reader of these tables behind it. One DO
-- block keeps it all or nothing, and leaves no aborted transaction in which
-- Prisma could not record the error: it prints it and stores it in "logs" of
-- "_prisma_migrations".
--
-- A failure changes nothing here but is NOT retried: every later
-- `migrate deploy`, so every start of the API container, stops with P3009
-- until the failed run is marked as rolled back. Once the blocking
-- transaction is gone, with production's DATABASE_URL:
--   ./node_modules/.bin/prisma migrate resolve --rolled-back 20261223120000_genre_filter_index
-- and deploy again.
--
-- Down (revert by hand):
--   CREATE INDEX "Episode_animeId_number_idx" ON "Episode"("animeId", "number");
--   DROP INDEX "RemoteRequest_status_createdAt_idx";
--   DROP INDEX "AnimeGenre_genreId_animeId_idx";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261223120000_genre_filter_index';

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE INDEX "AnimeGenre_genreId_animeId_idx" ON "AnimeGenre"("genreId", "animeId");
  CREATE INDEX "RemoteRequest_status_createdAt_idx" ON "RemoteRequest"("status", "createdAt");

  -- Last: it takes an exclusive lock on "Episode".
  DROP INDEX "Episode_animeId_number_idx";
END
$$;
