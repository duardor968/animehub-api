import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';

const RULE = 'no-restricted-syntax';

/** What the project's ESLint config says of this code in that file. */
async function complaints(file: string, code: string) {
  const config = (await new ESLint().calculateConfigForFile(file)) as {
    rules: Record<string, Linter.RuleEntry>;
  };
  return new Linter()
    .verify(code, {
      languageOptions: { parser: tseslint.parser },
      rules: { [RULE]: config.rules[RULE] ?? 'off' },
    })
    .map(({ ruleId, severity }) => ({ ruleId, severity }));
}

const refused = [{ ruleId: RULE, severity: 2 }];

describe('AnimeAV1 details only through AnimeDetailFlight (lint)', () => {
  it.each([
    'this.source.getAnime(slug, signal);',
    'this.source?.getAnime(slug);',
    'this.animeAv1.getAnime(slug);',
    "this.source['getAnime'](slug);",
    'const ask = source.getAnime.bind(source);',
    'const { getAnime } = this.source;',
    "const { 'getAnime': ask } = this.source;",
  ])('refuses %s in a service', async (code) => {
    expect(await complaints('src/home/home.service.ts', code)).toEqual(refused);
  });

  it('allows the owner, the specs and the services of this API', async () => {
    const call = 'this.source.getAnime(slug, signal);';
    expect(await complaints('src/source/anime-detail-flight.ts', call)).toEqual(
      [],
    );
    expect(
      await complaints('src/source/animeav1.service.spec.ts', call),
    ).toEqual([]);
    expect(
      await complaints(
        'src/anime/anime.controller.ts',
        'this.animeService.getAnime(slug); this.sitemapService.getAnime();',
      ),
    ).toEqual([]);
  });
});
