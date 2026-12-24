// Hono backend (no React, no Next.js) -- uses the shared node/TypeScript flat
// config from @pazarsync/eslint-config. The dump-openapi.ts script and tests/
// are linted alongside src/.
import base, {
  SPREADSHEET_TESTING_MESSAGE,
  SPREADSHEET_TESTING_PATHS,
  SPREADSHEET_TESTING_PATTERNS,
} from '@pazarsync/eslint-config';

export default [
  ...base,
  {
    // The key rotation decrypts the marketplace credentials of every organization, so
    // only its operator script (scripts/rotate-encryption-key.ts) may import it. Flat
    // config replaces rule options instead of merging them, so this block repeats the
    // shared spreadsheet ban.
    files: ['src/**'],
    ignores: ['src/services/encryption-key-rotation.service.ts', '**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: SPREADSHEET_TESTING_PATHS,
          patterns: [
            { group: SPREADSHEET_TESTING_PATTERNS, message: SPREADSHEET_TESTING_MESSAGE },
            {
              group: ['**/encryption-key-rotation.service', '**/reencrypt-secret'],
              message:
                'Only scripts/rotate-encryption-key.ts may use the key rotation: it decrypts the credentials of every organization.',
            },
          ],
        },
      ],
    },
  },
];
