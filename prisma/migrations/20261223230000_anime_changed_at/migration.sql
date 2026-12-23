-- "Anime"."changedAt": when the information of an anime that clients store or
-- show last changed (GET /anime/changes). Triggers keep it, so that every
-- writer moves it and a write that changes nothing does not. Score and votes
-- are left out on purpose: the source renews them for its whole catalog at
-- once, and clients read them again whenever they show them.
--
-- "contentUpdatedAt" stays as it is: it is the sitemap's lastmod and follows
-- only the detail's title, synopsis, episode list and own relations.
--
-- Every existing anime starts as changed now: changes from before this
-- migration are unknown, and a question about them finds more anime than one
-- answer lists, which the API reports as incomplete.
--
-- The tables are locked together or not at all, and without queueing: while
-- one of them is in use nobody waits behind this migration nor deadlocks with
-- it. After 60 s without finding them free (a backup reads them all while it
-- runs), it fails and changes nothing. One DO block leaves no aborted
-- transaction in which Prisma could not record the error: it prints it and
-- stores it in "logs" of "_prisma_migrations".
--
-- A failure is NOT retried: every later `migrate deploy`, so every start of
-- the API container, stops with P3009 until the failed run is marked as
-- rolled back. Once the blocking transaction is gone, with production's
-- DATABASE_URL:
--   ./node_modules/.bin/prisma migrate resolve --rolled-back 20261223230000_anime_changed_at
-- and deploy again.
--
-- After restoring a dump, "changedAt" goes back with the data and no client
-- would hear of it:
--   UPDATE "Anime" SET "changedAt" = now() AT TIME ZONE 'UTC';
--
-- The previous API version works with it applied. Down (revert by hand):
--   DROP FUNCTION "anime_stamp_change", "anime_of_rows_changed",
--     "anime_of_episodes_changed", "anime_of_relations_changed",
--     "anime_of_relations_updated", "anime_of_taxonomy_changed" CASCADE;
--   ALTER TABLE "Anime" DROP COLUMN "changedAt";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261223230000_anime_changed_at';

DO $migration$
DECLARE
  give_up_at CONSTANT timestamptz := clock_timestamp() + interval '60 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE "Anime", "Episode", "AnimeRelation", "AnimeGenre", "Genre", "Category"
        IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > give_up_at THEN RAISE; END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;

  -- The columns hold UTC without saying so, as Prisma writes them.
  PERFORM set_config('TimeZone', 'UTC', true);
  ALTER TABLE "Anime"
    ADD COLUMN "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
  CREATE INDEX "Anime_changedAt_idx" ON "Anime"("changedAt");

  -- The one place that sets the time. It runs with the row locked, so an
  -- anime's changes are stamped in the order they commit, each later than the
  -- one before. It is never earlier than the start of its transaction, which
  -- is what the API waits for before it calls a moment settled.
  CREATE FUNCTION "anime_stamp_change"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    NEW."changedAt" := clock_timestamp() AT TIME ZONE 'UTC';
    IF TG_OP = 'UPDATE' THEN
      NEW."changedAt" := greatest(NEW."changedAt", OLD."changedAt" + interval '1 millisecond');
    END IF;
    RETURN NEW;
  END $$;

  CREATE TRIGGER "Anime_stamp_insert" BEFORE INSERT ON "Anime"
    FOR EACH ROW EXECUTE FUNCTION "anime_stamp_change"();
  -- What an anime's own answers show, except score and votes. "changedAt" is
  -- here for the triggers below, which only ask for a new stamp.
  CREATE TRIGGER "Anime_stamp_update" BEFORE UPDATE ON "Anime"
    FOR EACH ROW WHEN (
      (OLD."changedAt", OLD."slug", OLD."title", OLD."alternativeTitle", OLD."synopsis",
       OLD."posterUrl", OLD."backdropUrl", OLD."trailerUrl", OLD."status", OLD."availability",
       OLD."categoryId", OLD."startDate", OLD."endDate", OLD."nextEpisodeAt",
       OLD."latestEpisodePublishedAt", OLD."episodeCount", OLD."mature")
      IS DISTINCT FROM
      (NEW."changedAt", NEW."slug", NEW."title", NEW."alternativeTitle", NEW."synopsis",
       NEW."posterUrl", NEW."backdropUrl", NEW."trailerUrl", NEW."status", NEW."availability",
       NEW."categoryId", NEW."startDate", NEW."endDate", NEW."nextEpisodeAt",
       NEW."latestEpisodePublishedAt", NEW."episodeCount", NEW."mature")
    ) EXECUTE FUNCTION "anime_stamp_change"();

  -- Episodes and genres an anime gains or loses.
  CREATE FUNCTION "anime_of_rows_changed"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
    WHERE "id" IN (SELECT "animeId" FROM changed);
    RETURN NULL;
  END $$;

  CREATE TRIGGER "Episode_inserted" AFTER INSERT ON "Episode"
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_rows_changed"();
  CREATE TRIGGER "Episode_deleted" AFTER DELETE ON "Episode"
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_rows_changed"();
  CREATE TRIGGER "AnimeGenre_inserted" AFTER INSERT ON "AnimeGenre"
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_rows_changed"();
  CREATE TRIGGER "AnimeGenre_deleted" AFTER DELETE ON "AnimeGenre"
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_rows_changed"();

  CREATE FUNCTION "anime_of_episodes_changed"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
    WHERE "id" IN (
      SELECT unnest(ARRAY[o."animeId", n."animeId"])
      FROM before_update o JOIN after_update n USING ("id")
      WHERE (o."sourceId", o."animeId", o."number", o."title", o."imageUrl", o."publishedAt")
        IS DISTINCT FROM (n."sourceId", n."animeId", n."number", n."title", n."imageUrl", n."publishedAt"));
    RETURN NULL;
  END $$;

  CREATE TRIGGER "Episode_updated" AFTER UPDATE ON "Episode"
    REFERENCING OLD TABLE AS before_update NEW TABLE AS after_update
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_episodes_changed"();

  -- A relation shows on both of its ends.
  CREATE FUNCTION "anime_of_relations_changed"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
    WHERE "id" IN (
      SELECT unnest(ARRAY["sourceAnimeId", "targetAnimeId"]) FROM changed);
    RETURN NULL;
  END $$;

  CREATE TRIGGER "AnimeRelation_inserted" AFTER INSERT ON "AnimeRelation"
    REFERENCING NEW TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_relations_changed"();
  CREATE TRIGGER "AnimeRelation_deleted" AFTER DELETE ON "AnimeRelation"
    REFERENCING OLD TABLE AS changed
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_relations_changed"();

  -- The position orders the list of the anime the relation starts from, so
  -- only that one changes; the one it points to carries it too, unused.
  CREATE FUNCTION "anime_of_relations_updated"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
    WHERE "id" IN (
      SELECT unnest(
        CASE WHEN (o."sourceAnimeId", o."targetAnimeId", o."kind")
                IS DISTINCT FROM (n."sourceAnimeId", n."targetAnimeId", n."kind")
          THEN ARRAY[o."sourceAnimeId", n."sourceAnimeId", o."targetAnimeId", n."targetAnimeId"]
          ELSE ARRAY[n."sourceAnimeId"] END)
      FROM before_update o JOIN after_update n USING ("id")
      WHERE (o."sourceAnimeId", o."targetAnimeId", o."kind", o."position")
        IS DISTINCT FROM (n."sourceAnimeId", n."targetAnimeId", n."kind", n."position"));
    RETURN NULL;
  END $$;

  CREATE TRIGGER "AnimeRelation_updated" AFTER UPDATE ON "AnimeRelation"
    REFERENCING OLD TABLE AS before_update NEW TABLE AS after_update
    FOR EACH STATEMENT EXECUTE FUNCTION "anime_of_relations_updated"();

  -- A renamed genre or category shows on all of its anime.
  CREATE FUNCTION "anime_of_taxonomy_changed"() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  BEGIN
    IF TG_TABLE_NAME = 'Genre' THEN
      UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
      WHERE "id" IN (SELECT "animeId" FROM "AnimeGenre" WHERE "genreId" = NEW."id");
    ELSE
      UPDATE "Anime" SET "changedAt" = "changedAt" + interval '1 millisecond'
      WHERE "categoryId" = NEW."id";
    END IF;
    RETURN NULL;
  END $$;

  CREATE TRIGGER "Genre_renamed" AFTER UPDATE ON "Genre"
    FOR EACH ROW WHEN ((OLD."sourceId", OLD."name", OLD."slug") IS DISTINCT FROM (NEW."sourceId", NEW."name", NEW."slug"))
    EXECUTE FUNCTION "anime_of_taxonomy_changed"();
  CREATE TRIGGER "Category_renamed" AFTER UPDATE ON "Category"
    FOR EACH ROW WHEN ((OLD."sourceId", OLD."name", OLD."slug") IS DISTINCT FROM (NEW."sourceId", NEW."name", NEW."slug"))
    EXECUTE FUNCTION "anime_of_taxonomy_changed"();
END
$migration$;
