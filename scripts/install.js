#!/usr/bin/env node
// Installs codegram (telegram-notify) as an opencode global plugin.
// Copies telegram-notify.js into ~/.config/opencode/plugins/ (auto-discovered).

import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const destDir = join(homedir(), ".config", "opencode", "plugins");
const src = join(import.meta.dirname, "..", "telegram-notify.js");
const dest = join(destDir, "telegram-notify.js");

if (!existsSync(src)) {
  console.error(`Source not found: ${src}`);
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });
copyFileSync(src, dest);
console.log(`Installed codegram to ${dest}`);
console.log("\nNext steps:");
console.log("  1. Set env vars (see README.md → Setup)");
console.log("  2. Restart opencode");
console.log("  3. Send a message to your bot on Telegram");
