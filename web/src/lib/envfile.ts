/** A secret's name: an environment variable name. The core checks again. */
export const NAME = /^[A-Z_][A-Z0-9_]*$/;
/** Mirrors the core's `SECRET_LIMITS`: the contract is imported for types only. The core checks again. */
export const SECRET_LIMITS = { perProject: 20, minValue: 8, maxValue: 8192 } as const;

export interface EnvFileEntry {
  name: string;
  value: string;
}

/** A line that cannot be imported. The reason never holds the value, nor text that may be one. */
export interface EnvFileProblem {
  line: number;
  reason: string;
}

/**
 * Parses a typical env file: `NAME=value` lines, blank lines, `#` comments, an optional `export ` prefix and one pair
 * of matching surrounding quotes. No escapes, multi-line values or `${VAR}` expansion.
 */
export function parseEnvFile(text: string): { entries: EnvFileEntry[]; problems: EnvFileProblem[] } {
  const entries: EnvFileEntry[] = [];
  const problems: EnvFileProblem[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length) : trimmed;
    const at = body.indexOf("=");
    if (at < 0) return problems.push({ line, reason: "No = between a name and a value." });
    const name = body.slice(0, at).trim();
    let value = body.slice(at + 1);
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
    if (!NAME.test(name)) {
      problems.push({ line, reason: "The name is not capital letters, digits and underscores, not starting with a digit." });
    } else if (value.length < SECRET_LIMITS.minValue || value.length > SECRET_LIMITS.maxValue) {
      problems.push({ line, reason: `The value of ${name} is not ${SECRET_LIMITS.minValue} to ${SECRET_LIMITS.maxValue} characters.` });
    } else if (seen.has(name)) {
      problems.push({ line, reason: `${name} is repeated.` });
    } else {
      seen.add(name);
      entries.push({ name, value });
    }
  });
  return { entries, problems };
}
