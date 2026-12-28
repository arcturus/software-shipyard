/**
 * Reading the screenshots an agent left as proof of work, and the shipyard's reasons when there are
 * none.
 */
import fs from "node:fs";
import path from "node:path";
import { oneLine } from "./cards.js";
import { PROOF_LIMITS, type ImageType, type ProofInput, type ProofShot, type SkippedProof } from "./types.js";
import { sniffImage } from "../jobs/github.js";

export const IMAGE_EXTENSIONS: Record<ImageType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** The root of every job's proof folder: under `/tmp`, which the sandboxed shell may write, outside every checkout. */
export const PROOF_ROOT = "/tmp/shipyard-proof";

/** The shipyard's reason when a job had no proof folder because the project's sandbox is off. */
export const NO_PROOF_SANDBOX = "The project's sandbox is off, so the building agent had no browser and was not asked for screenshots.";
/** The same, when the sandbox is on but local sockets are off. */
export const NO_PROOF_SOCKETS = "Local sockets are off for this project, so the building agent's browser could not start and it was not asked for screenshots.";
/** The same, for a job given no proof folder for another reason. */
export const NO_PROOF_FOLDER = "The job had no proof folder, so the building agent was not asked for screenshots.";

/**
 * The screenshots listed in `entries` that may be kept, read from `dir`, and the rest with why:
 * outside the folder (after resolving links), missing, over the size limit, not a PNG, JPEG or WebP
 * by its bytes, an unknown criterion, or past the count limit. Exported for tests.
 */
export function readProof(dir: string, entries: unknown[], criteria: number): { shots: { shot: ProofShot; data: Buffer }[]; skipped: SkippedProof[] } {
  const shots: { shot: ProofShot; data: Buffer }[] = [];
  const skipped: SkippedProof[] = [];
  const inside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  let root: string;
  try {
    root = fs.realpathSync(dir);
  } catch {
    root = path.resolve(dir);
  }
  for (const raw of entries) {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof ProofInput, unknown>>;
    const file = typeof entry.file === "string" ? entry.file : "";
    const skip = (reason: string) => skipped.push({ file: oneLine(file) || "(no name)", reason });
    if (!file.trim()) {
      skip("the entry names no file");
      continue;
    }
    if (shots.length >= PROOF_LIMITS.files) {
      skip(`the job already has ${PROOF_LIMITS.files} screenshots, the most that are kept`);
      continue;
    }
    const criterion = entry.criterion;
    if (typeof criterion !== "number" || !Number.isInteger(criterion) || criterion < 1 || criterion > criteria) {
      skip(`it names no acceptance criterion of the spec (${criteria === 1 ? "only 1" : `1 to ${criteria}`})`);
      continue;
    }
    const target = path.resolve(root, file);
    if (!inside(root, target)) {
      skip("it is outside the proof folder");
      continue;
    }
    let real: string;
    try {
      real = fs.realpathSync(target);
    } catch {
      skip("it is missing from the proof folder");
      continue;
    }
    if (!inside(root, real)) {
      skip("it is outside the proof folder");
      continue;
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      skip("it is not a file");
      continue;
    }
    if (stat.size > PROOF_LIMITS.bytes) {
      skip(`it is over the limit of ${PROOF_LIMITS.bytes / (1024 * 1024)} MB`);
      continue;
    }
    const data = fs.readFileSync(real);
    const type = sniffImage(data);
    if (!type || type === "image/gif") {
      skip("it is not a PNG, JPEG or WebP image");
      continue;
    }
    const text = (value: unknown) => (typeof value === "string" ? oneLine(value) : "");
    shots.push({
      shot: {
        file: `${String(shots.length + 1).padStart(2, "0")}.${IMAGE_EXTENSIONS[type]}`,
        type,
        criterion,
        caption: text(entry.caption),
        url: text(entry.url),
        viewport: text(entry.viewport),
      },
      data,
    });
  }
  return { shots, skipped };
}
