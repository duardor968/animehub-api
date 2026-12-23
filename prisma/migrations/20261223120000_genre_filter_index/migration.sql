-- The catalog's genre filter reads "AnimeGenre" by genre (a seq scan without
-- this index). "Episode_animeId_number_idx" duplicated the unique index on the
-- same columns, "Episode_animeId_number_key", which stays.
--
-- Down (revert by hand, then delete this migration's row from
-- "_prisma_migrations"):
--   CREATE INDEX "Episode_animeId_number_idx" ON "Episode"("animeId", "number");
--   DROP INDEX "AnimeGenre_genreId_animeId_idx";

-- DropIndex
DROP INDEX "Episode_animeId_number_idx";

-- CreateIndex
CREATE INDEX "AnimeGenre_genreId_animeId_idx" ON "AnimeGenre"("genreId", "animeId");
