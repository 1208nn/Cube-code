import { defineConfig } from "eslint/config";
import typescriptEslint from "typescript-eslint";

export default defineConfig([
  {
    files: ["**/*.ts"],
    extends: [typescriptEslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true },
    },
    rules: {
      "@typescript-eslint/naming-convention": [
        "warn",
        {
          selector: "import",
          format: ["camelCase", "PascalCase"],
        },
      ],

      curly: ["warn", "multi"],
      eqeqeq: "warn",
      semi: "warn",
      "arrow-body-style": ["warn", "as-needed"],
      "prefer-arrow-callback": "warn",
      "prefer-template": "warn",
      "object-shorthand": "warn",
      "prefer-destructuring": ["warn", { object: true }],
      "prefer-object-spread": "warn",
      "no-lonely-if": "warn",
      "no-unneeded-ternary": "warn",
      "no-useless-rename": "warn",
      "no-useless-computed-key": "warn",
      "no-useless-concat": "warn",
      "no-useless-return": "warn",
      "no-implicit-coercion": "warn",
      "@typescript-eslint/switch-exhaustiveness-check": "warn",
      "@typescript-eslint/consistent-type-imports": "warn",
      "@typescript-eslint/no-misused-promises": "warn",
      "@typescript-eslint/no-unnecessary-condition": "warn",
      "@typescript-eslint/prefer-nullish-coalescing": "warn",
      "@typescript-eslint/prefer-optional-chain": "warn",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/web/test/**/*.ts"],
    rules: {
      // Test mocks implement async interfaces without awaiting anything.
      "@typescript-eslint/require-await": "off",
    },
  },
]);
