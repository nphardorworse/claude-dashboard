import { readFile, writeFile, mkdir, rename, copyFile } from "fs/promises";
import { homedir } from "os";
import { join, basename } from "path";
import { PATHS } from "./paths";

/**
 * Escape control characters inside JSON string literals.
 */
const escapeControlCharsInStrings = (json: string): string =>
  json.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (match) =>
    match.replace(/[\x01-\x1F\x7F]/g, (ch) => {
      switch (ch) {
        case "\b": return "\\b";
        case "\t": return "\\t";
        case "\n": return "\\n";
        case "\f": return "\\f";
        case "\r": return "\\r";
        default: return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      }
    })
  );

/**
 * Recover a JSON object from a truncated or null-byte-padded file.
 * Strips nulls, then removes lines from the end until JSON.parse succeeds.
 */
const recoverTruncatedJson = (raw: string): unknown | null => {
  // Strip null bytes if present, then work with what remains
  const cleaned = raw.replace(/\x00/g, "");
  const lines = cleaned.split("\n");

  for (let i = lines.length; i > 0; i--) {
    const attempt = lines.slice(0, i).join("\n").trimEnd().replace(/,\s*$/, "");

    // Count unclosed braces/brackets to auto-close them
    let braces = 0, brackets = 0, inStr = false, esc = false;
    for (const ch of attempt) {
      if (esc) { esc = false; continue; }
      if (ch === "\\" && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") braces++;
      if (ch === "}") braces--;
      if (ch === "[") brackets++;
      if (ch === "]") brackets--;
    }

    const closing =
      "]".repeat(Math.max(0, brackets)) +
      "}".repeat(Math.max(0, braces));
    try {
      return JSON.parse(attempt + closing);
    } catch { continue; }
  }

  return null;
};

/** "line 3" for a JSON.parse error, when the engine says where it is. */
const errorLine = (err: Error, text: string): string => {
  const position = /at position (\d+)/.exec(err.message);
  return position ? ` (line ${text.slice(0, Number(position[1])).split("\n").length})` : "";
};

export const readJsonFile = async <T = unknown>(
  path: string
): Promise<T | null> => {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }

  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed) as T;
  } catch (err: unknown) {
    if (err instanceof SyntaxError) {
      // Recovery 1: trailing content after valid JSON (e.g. extra bracket)
      const posMatch = /after JSON at position (\d+)/.exec(err.message);
      if (posMatch) {
        try {
          return JSON.parse(trimmed.slice(0, Number(posMatch[1]))) as T;
        } catch { /* fall through */ }
      }

      // Recovery 2: escape control characters in string literals
      try {
        return JSON.parse(escapeControlCharsInStrings(trimmed)) as T;
      } catch { /* fall through */ }

      // Recovery 3: null-byte-padded / truncated file — strip nulls,
      // remove incomplete trailing lines, and close brackets
      const recovered = recoverTruncatedJson(trimmed);
      if (recovered !== null) return recovered as T;

      console.warn(`[file-io] Malformed JSON in ${path}${errorLine(err, trimmed)}. Treating as empty.`);
      return null;
    }
    throw err;
  }
};

export const ensureDir = async (dirPath: string): Promise<void> => {
  await mkdir(dirPath, { recursive: true });
};

export const createBackup = async (filePath: string): Promise<void> => {
  try {
    await readFile(filePath);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return; // File doesn't exist, nothing to back up
    }
    console.error(`[file-io] Failed to read ${filePath} for backup:`, err);
    throw err;
  }

  await ensureDir(PATHS.backupsDir);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupName = `${basename(filePath)}.${timestamp}.bak`;
  const backupPath = join(PATHS.backupsDir, backupName);
  await copyFile(filePath, backupPath);
};

/**
 * Throws, naming the file, when one of these files holds something that isn't
 * valid JSON. readJsonFile guesses at such a file or treats it as empty, which
 * is fine for showing it, but saving that guess would lose the user's settings.
 * Missing and empty files pass.
 */
export const assertValidJson = async (...paths: string[]): Promise<void> => {
  for (const path of paths) {
    const raw = await readFile(path, "utf-8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
    const text = raw.replace(/^\uFEFF/, "").trimEnd();
    if (!text) continue;
    try {
      JSON.parse(text);
    } catch (err: unknown) {
      const shown = path.replace(homedir(), "~");
      // Leave out the parser's own message: it can quote the file, secrets included.
      throw new Error(
        `${shown} is not valid JSON${errorLine(err as Error, text)}, so nothing was saved. Fix the file, then try again.`
      );
    }
  }
};

export const writeJsonFile = async (
  path: string,
  data: unknown
): Promise<void> => {
  await assertValidJson(path);
  await createBackup(path);

  const tmpPath = `${path}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)  }\n`, "utf-8");
  await rename(tmpPath, path);
};
