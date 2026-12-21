import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // `skills/` ships with the agent skills (a dependency-free script and a connector template
  // outside every tsconfig project); it is not part of the workspace build. `.claude/skills/`
  // holds symlinks into it, and an editor that opens a template through one of those paths
  // would otherwise lint a file `eslint .` never sees, so ignore both spellings.
  {
    ignores: [
      '**/dist/',
      '**/node_modules/',
      'coverage/',
      'skills/',
      '.claude/',
      // Release tarballs and the Node download cache (scripts/build-release.sh), and the
      // gitignored local testing examples.
      'dist-release/',
      '.cache/',
      'local/',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.strictTypeChecked, ...tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    // A file a person names may be a secrets file named by mistake, and the yaml library's
    // errors and warnings quote the lines around a syntax error (#341).
    files: ['packages/*/src/**/*.ts', 'connectors/*/src/**/*.ts'],
    ignores: ['**/*.test.ts', 'packages/core/src/parse-text.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'yaml',
              importNames: ['parse', 'parseDocument', 'parseAllDocuments'],
              message:
                'Parse with parseYamlText (packages/core/src/parse-text.ts): its errors never quote the text.',
            },
          ],
        },
      ],
    },
  },
  {
    // Test fixtures are run by Node straight from source (`node fixture.ts`) and import the
    // connector SDK by relative `.ts` path, so they sit outside every tsconfig project.
    files: ['packages/*/test/fixtures/**/*.ts'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  // Must come last: eslint-config-prettier switches off formatting rules, and `quotes` and
  // `curly` are the two it lets us re-enable (Prettier is configured with singleQuote and
  // never removes braces, so they don't conflict).
  prettier,
  {
    rules: {
      quotes: ['error', 'single', { avoidEscape: true }],
      // Bodies always get braces, so no `if (cond) doThing();` on one line. Prettier
      // (`npm run lint`) then keeps `if (cond) { doThing(); }` from staying on one line.
      curly: ['error', 'all'],
    },
  },
);
