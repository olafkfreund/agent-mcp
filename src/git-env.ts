import { stripSecrets } from "./secrets.ts";

export function gitEnv(): NodeJS.ProcessEnv {
  const env = stripSecrets(Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => !entry[0].startsWith("GIT_") && entry[1] !== undefined)));
  // Git is looked up in PATH: an empty or relative entry, or an empty PATH, would find one inside a checkout.
  const path = env.PATH?.split(":").filter((dir) => dir.startsWith("/")).join(":");
  if (path) env.PATH = path;
  else delete env.PATH;
  return env;
}
