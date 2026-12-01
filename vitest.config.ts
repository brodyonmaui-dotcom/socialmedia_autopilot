import { configDefaults, defineConfig } from "vitest/config";

// Changes from vitest defaults: compile .tsx with the automatic JSX runtime (React 19), so UI components can be
// imported in render smoke tests; never collect tests from agent worktrees (.claude/worktrees, their own checkouts).
export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: { exclude: [...configDefaults.exclude, ".claude/**"] },
});
