/**
 * Copy the committed hook into .git/hooks.
 *
 * WHY COPY, NOT `git config core.hooksPath`
 *
 * core.hooksPath is a local git config mutation. This repo's working
 * agreement is not to change git config from scripts. Copying the file
 * gives the same effect: `git commit` runs what is in .githooks/, and a
 * clone without this script still has a documented hook to install.
 *
 * Missing .git (an unpacked tree, a CI workspace that is not a repo) is
 * not an error — there is nothing to hook.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gitDir = join(root, ".git");

if (!existsSync(gitDir)) {
  process.exit(0);
}

const hooksDir = join(gitDir, "hooks");
mkdirSync(hooksDir, { recursive: true });
copyFileSync(join(root, ".githooks", "pre-commit"), join(hooksDir, "pre-commit"));
try {
  chmodSync(join(hooksDir, "pre-commit"), 0o755);
} catch {
  // Windows: git's bash still runs the hook; the executable bit is optional.
}
