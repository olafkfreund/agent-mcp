// npm leaves symlinks out of a package, so the plugin's skills are a real copy while packing.
// `copy` runs before packing; `link` puts the repository's symlink back afterwards.
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const target = fileURLToPath(new URL("../plugins/claude/skills", import.meta.url));
const mode = process.argv[2];
if (mode !== "copy" && mode !== "link") throw new Error("usage: plugin-skills.mjs copy|link");

// Removes the link itself, never what it points to.
rmSync(target, { recursive: true, force: true });
if (mode === "copy") cpSync(fileURLToPath(new URL("../skills", import.meta.url)), target, { recursive: true });
else symlinkSync("../../skills", target);
