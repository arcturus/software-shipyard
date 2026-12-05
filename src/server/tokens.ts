import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** One agent connection: who it is and what it may see. */
export interface AgentToken {
  id: string;
  token: string;
  /** false hides the management tools. */
  manage: boolean;
  /** "*" or the project ids this agent may see. */
  projects: "*" | string[];
}

export interface Tokens {
  ownerToken: string;
  agents: AgentToken[];
}

export function tokensPath(yardPath: string): string {
  return path.join(yardPath, ".state", "tokens.json");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function isTokens(value: unknown): value is Tokens {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.ownerToken !== "string" || v.ownerToken.length < 16) return false;
  if (!Array.isArray(v.agents)) return false;
  return v.agents.every((a) => {
    if (typeof a !== "object" || a === null) return false;
    const agent = a as Record<string, unknown>;
    const projectsOk =
      agent.projects === "*" || (Array.isArray(agent.projects) && agent.projects.every((p) => typeof p === "string"));
    return (
      typeof agent.id === "string" &&
      typeof agent.token === "string" &&
      agent.token.length >= 16 &&
      typeof agent.manage === "boolean" &&
      projectsOk
    );
  });
}

/**
 * Reads `<yard>/.state/tokens.json`, creating it with fresh random tokens on
 * first start. The file is only readable by its owner (mode 0600). A file that
 * exists but is malformed is an error: it is never silently replaced.
 */
export async function loadOrCreateTokens(yardPath: string): Promise<Tokens> {
  const file = tokensPath(yardPath);
  let raw: string | undefined;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON. Fix it or delete it to generate new tokens.`);
    }
    if (!isTokens(parsed)) {
      throw new Error(`${file} does not have the expected shape. Fix it or delete it to generate new tokens.`);
    }
    await chmod(file, 0o600).catch(() => undefined);
    return parsed;
  }

  const tokens: Tokens = {
    ownerToken: newToken(),
    agents: [{ id: "local-agent", token: newToken(), manage: true, projects: "*" }],
  };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
  await chmod(file, 0o600);
  return tokens;
}

function sameToken(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** The bearer token of a request, if it has one. */
export function bearerToken(header: string | undefined | null): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

export function isOwnerToken(tokens: Tokens, candidate: string | undefined): boolean {
  return candidate !== undefined && sameToken(tokens.ownerToken, candidate);
}

export function findAgent(tokens: Tokens, candidate: string | undefined): AgentToken | undefined {
  if (candidate === undefined) return undefined;
  return tokens.agents.find((agent) => sameToken(agent.token, candidate));
}
