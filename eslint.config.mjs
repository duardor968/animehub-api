// @ts-check
import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['eslint.config.mjs', 'src/generated/**'],
  },
  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.vitest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
  {
    // Every AnimeAV1 detail goes through AnimeDetailFlight. Any getAnime is
    // refused but those of the API's own services, so a new name for the
    // source client is refused too.
    files: ['src/**/*.ts'],
    ignores: ['src/source/anime-detail-flight.ts', 'src/**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          "MemberExpression[property.name='getAnime']:not([object.property.name=/^(anime|sitemap)Service$/])",
          "MemberExpression[property.value='getAnime']",
          "ObjectPattern > Property[key.name='getAnime']",
          "ObjectPattern > Property[key.value='getAnime']",
        ].map((selector) => ({
          selector,
          message:
            'Ask AnimeDetailFlight for an anime detail: it owns every request to AnimeAV1 for one.',
        })),
      ],
    },
  },
);
