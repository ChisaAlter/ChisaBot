export function browserCandidates(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): string[];

export function resolveBrowserExecutable(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
): string | null;

export function headlessChromiumArgs(platform?: NodeJS.Platform): string[];
