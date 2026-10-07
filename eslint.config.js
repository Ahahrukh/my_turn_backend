// ESLint flat config: the recommended correctness rules on Node.js ES modules. Formatting is Prettier's job
// (.prettierrc.json), so no stylistic rules are enabled here.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'uploads/', 'coverage/'] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: {
      // `_name` marks a parameter that must exist (e.g. Express's 4-argument error handler) but is not used, and
      // `{ secret, ...rest }` is the usual way to drop fields from an object.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', ignoreRestSiblings: true }],
    },
  },
];
