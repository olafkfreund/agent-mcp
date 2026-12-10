import { stripSecrets } from "./policy.ts";

export const gitEnv = (): NodeJS.ProcessEnv => stripSecrets(Object.fromEntries(Object.entries(process.env)
  .filter((entry): entry is [string, string] => !entry[0].startsWith("GIT_") && entry[1] !== undefined)));
