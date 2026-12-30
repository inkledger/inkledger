import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

// What a part of the server may not import: the same modules named by import() are caught too.
// The agent's `await import("../router")` (api/agent/writeRequests.ts) stays allowed on purpose: it
// is the tRPC caller, not the AI layer.
const aiBoundary = {
  selector: 'ImportExpression[source.value=/\\/(ai|chat\\/ai)(\\/|\\.|$)/]',
  group: ['**/ai/**', '**/routers/ai*', '**/chat/ai*'],
  message: 'Issue work and the agent API must not import the AI layer (api/ai/**, the ai routers, chat/ai): move what they share to api/work.',
}
const codeBoundary = {
  selector: 'ImportExpression[source.value=/^(\\.\\.?\\/)+code\\/(?!index$)/]',
  regex: '^(\\.\\.?/)+code/(?!index$)',
  message: 'Import the repositories people read from api/code (its index) only.',
}
const serverBoundaries = (...boundaries) => ({
  'no-restricted-syntax': ['error', ...boundaries.map(({ selector, message }) => ({ selector, message }))],
  'no-restricted-imports': ['error', { patterns: boundaries.map(({ group, regex, message }) => (group ? { group, message } : { regex, message })) }],
})
const aiFree = ['api/agent/**/*.ts', 'api/work/**/*.ts', 'api/routers/work.ts', 'api/issues/agentCopy.ts']

export default defineConfig([
  // Build outputs (the native shell's Rust and Android builds write JS there too), and the local-only studio
  globalIgnores(['dist', 'coverage', 'drizzle', 'drizzle.config.ts', 'src-tauri/target', 'src-tauri/gen', '.claude', 'studio', 'dist-pages', 'site/.gen']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommendedTypeChecked,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // shadcn convention: variant helpers live next to their component
      'react-refresh/only-export-components': ['error', { allowExportNames: ['buttonVariants'] }],
      // Async event handlers (onClick={async …}) are fine in React.
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      // tRPC procedures and mocks are async by contract, awaiting or not.
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    // The public site's pages are rendered once to static HTML: no fast refresh to keep.
    files: ['site/**/*.tsx'],
    rules: { 'react-refresh/only-export-components': 'off' },
  },
  {
    // Tests poke at untyped mock bodies and JSON on purpose.
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/no-misused-promises': 'off',
    },
  },
  {
    files: ['api/**/*.ts', 'db/**/*.ts', 'contracts/**/*.ts', 'scripts/**/*.ts', '*.config.ts'],
    languageOptions: { globals: globals.node },
  },
  // Two boundaries of the server. A later block replaces an earlier one's rule, so a file under both
  // is given both lists at once (serverBoundaries).
  {
    // The repositories people read are a module of their own: the rest of the server takes from its
    // index only. Its runner (api/ai-runner.ts) is built from inside, and tests may look inside.
    files: ['api/**/*.ts'],
    ignores: ['api/code/**', 'api/ai-runner.ts', 'api/**/*.test.ts'],
    rules: serverBoundaries(codeBoundary),
  },
  {
    // The agent API and issue work never depend on the AI layer: MCP works with AI turned off.
    // This guards direct imports only: a file that imports one that imports the AI layer isn't seen
    // (the agent routes reach the whole appRouter through callerFor, so the chain can't be cut by a test either).
    files: aiFree,
    rules: serverBoundaries(aiBoundary),
  },
  {
    files: aiFree,
    ignores: ['api/**/*.test.ts'],
    rules: serverBoundaries(aiBoundary, codeBoundary),
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    // Issue links come from issuePath (src/lib/issues.ts): by identity when known.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/issues.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TemplateLiteral > TemplateElement[value.raw=/^\\/issues\\//]',
          message: 'Link to an issue with issuePath() from @/lib/issues.',
        },
        {
          // The app decides by capability, never by which service it is (§4.1).
          selector: "BinaryExpression[operator=/^[!=]==?$/] > Literal[value=/^(jira|github|gitlab|azure|gitea|linear|youtrack|shortcut|plane|openproject|redmine|trello|asana|clickup|monday|notion|wrike|basecamp|todoist|planner|tempo|harvest|clockify|toggl|everhour)$/]",
          message: 'Decide by a connection\'s capabilities (useConnections), not by its service.',
        },
      ],
    },
  },
  {
    // Missing on plain http pages (the dev server opened from another machine).
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/randomId.ts', 'src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'crypto', property: 'randomUUID', message: 'Use randomUUID() from @/lib/randomId: it works on plain http pages too.' },
      ],
    },
  },
])
