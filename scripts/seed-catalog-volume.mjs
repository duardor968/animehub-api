// Fills a local, migrated database with a catalog the size of production's
// (4,500 anime, 46 genres, about 61,000 episodes) to measure query plans.
// Synthetic data only; refuses any host but loopback and a non-empty catalog.
//
//   DATABASE_URL=postgresql://…@127.0.0.1:5432/scratch node scripts/seed-catalog-volume.mjs
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
  throw new Error('The volume seed only runs against a local database');
}
const schema = new URL(url).searchParams.get('schema') ?? 'public';
const ANIME = Number(process.env.SEED_ANIME ?? 4_500);
const GENRES = 46;
const CATEGORIES = 8;

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM "Anime"');
  if (rows[0].n > 0) throw new Error('The catalog is not empty');
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO "Genre" ("id", "sourceId", "name", "slug")
     SELECT 'genre-' || g, g::text, 'Genre ' || g,
            CASE g WHEN 1 THEN 'accion' WHEN 2 THEN 'aventura' WHEN 3 THEN 'comedia' ELSE 'genre-' || g END
     FROM generate_series(1, $1) AS g`,
    [GENRES],
  );
  await client.query(
    `INSERT INTO "Category" ("id", "sourceId", "name", "slug")
     SELECT 'category-' || c, c::text, 'Category ' || c,
            CASE c WHEN 1 THEN 'tv-anime' WHEN 2 THEN 'pelicula' ELSE 'category-' || c END
     FROM generate_series(1, $1) AS c`,
    [CATEGORIES],
  );
  // Source ids grow with the order the source added them; titles and
  // dates spread over the alphabet and 1960-2027.
  await client.query(
    `INSERT INTO "Anime" ("id", "sourceId", "slug", "title", "synopsis", "status",
       "availability", "categoryId", "startDate", "score", "votes", "sourceUrl",
       "lastSeenAt", "lastFetchedAt", "detailFetchedAt", "nextRefreshAt", "updatedAt")
     SELECT 'anime-' || a, a::text, 'anime-' || a,
            chr(65 + (a * 7) % 26) || ' title ' || md5(a::text),
            repeat('Synopsis ', 40),
            (CASE WHEN a % 130 = 0 THEN 'AIRING' WHEN a % 97 = 0 THEN 'UPCOMING' ELSE 'FINISHED' END)::"AnimeStatus",
            (CASE WHEN a % 211 = 0 THEN 'UNAVAILABLE' ELSE 'AVAILABLE' END)::"SourceAvailability",
            'category-' || (1 + a % $2),
            make_timestamp(1960 + a % 68, 1 + a % 12, 1 + a % 28, 0, 0, 0),
            5 + (a % 50) / 10.0, (a * 37) % 5000,
            'https://animeav1.com/media/anime-' || a,
            now(), now(), now(), now() + interval '30 days', now()
     FROM generate_series(1, $1) AS a`,
    [ANIME, CATEGORIES],
  );
  // About 3.6 genres per anime, skewed like the source's (action and
  // comedy on about a third of the catalog, the rarest on a few dozen).
  await client.query(
    `INSERT INTO "AnimeGenre" ("animeId", "genreId")
     SELECT 'anime-' || a, 'genre-' || g
     FROM generate_series(1, $1) AS a, generate_series(1, $2) AS g
     WHERE abs(hashtext(a || ':' || g)) % 1000 < greatest(4, 320 - g * 14)`,
    [ANIME, GENRES],
  );
  // 1 to 27 episodes each (about 13.6 on average) plus one long series.
  await client.query(
    `INSERT INTO "Episode" ("id", "sourceId", "animeId", "number", "title",
       "imageUrl", "sourcePath", "publishedAt", "lastSeenAt", "updatedAt")
     SELECT 'episode-' || a || '-' || n, a || '-' || n, 'anime-' || a, n,
            'Episode ' || n, 'https://cdn.test/' || a || '/' || n || '.jpg',
            '/media/anime-' || a || '/' || n, now() - (n || ' days')::interval,
            now(), now()
     FROM generate_series(1, $1) AS a,
          LATERAL generate_series(1, CASE WHEN a = 1 THEN 1180 ELSE 1 + a % 27 END) AS n`,
    [ANIME],
  );
  await client.query('COMMIT');
  await client.query('ANALYZE');
  const counts = await client.query(
    `SELECT (SELECT count(*) FROM "Anime")::int AS anime,
            (SELECT count(*) FROM "Genre")::int AS genres,
            (SELECT count(*) FROM "AnimeGenre")::int AS "animeGenres",
            (SELECT count(*) FROM "Episode")::int AS episodes`,
  );
  console.log(counts.rows[0]);
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
