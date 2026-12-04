// `npm run schema`: regenerates the published JSON Schema.
import { mkdirSync, writeFileSync } from "node:fs";
import { renderSchema } from "./config.ts";
import { renderProjectSchema } from "./project.ts";

mkdirSync(new URL("../schema/", import.meta.url), { recursive: true });
writeFileSync(new URL("../schema/config.schema.json", import.meta.url), renderSchema());
writeFileSync(new URL("../schema/project.schema.json", import.meta.url), renderProjectSchema());
