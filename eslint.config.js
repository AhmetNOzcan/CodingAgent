import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // .github/ holds tooling that is not part of this service.
  { ignores: ["dist", "node_modules", "coverage", ".github"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
);
