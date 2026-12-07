import { existsSync, readFileSync, writeFileSync } from "fs";
import { z } from "zod";
import { resolveLcpPath } from "../utils/resolvePaths.js";
import { extractStMethod, parseLcp, parseStClass, parseStMethods } from "../utils/lasalXml.js";
import { isProcessRunning } from "../utils/engine.js";
import { respond, fail } from "../utils/respond.js";
import { assertUnchanged, FileChangedError, stampFile } from "../core/project/locks.js";

const patchEditSchema = z.object({
  old_text: z.string().min(1).describe("Exact existing text block to replace."),
  new_text: z.string().describe("Replacement text (latin1-compatible)."),
  replace_all: z
    .boolean()
    .optional()
    .default(false)
    .describe("Replace every occurrence instead of requiring a unique match."),
});

export const classSourceSchema = {
  action: z
    .enum(["read", "write", "list_methods", "read_method", "patch"])
    .describe(
      "'read' returns full source; 'list_methods' lists method names & line ranges; " +
        "'read_method' returns one method body; 'patch' applies exact search/replace edits; " +
        "'write' overwrites the entire file.",
    ),
  class_name: z.string().describe("Name of the CLASS 2 class (e.g. 'Palletizer')."),
  lcp_path: z.string().optional().describe("Absolute path to the .lcp file. Omit to use the selected project."),
  include_header: z
    .boolean()
    .optional()
    .default(false)
    .describe("Also return the .h file contents (read only). Default false."),
  method_name: z
    .string()
    .optional()
    .describe("Method name (bare like 'Run' or qualified like 'Motor::Run') for read_method."),
  target: z
    .enum(["st", "h"])
    .optional()
    .default("st")
    .describe("Target file for 'patch' action ('st' or 'h'). Default 'st'."),
  edits: z
    .array(patchEditSchema)
    .min(1)
    .optional()
    .describe("Ordered search/replace edits for 'patch' action (atomic — all succeed or nothing is written)."),
  source: z
    .string()
    .optional()
    .describe("Full content to write to the .st file — must be latin1-compatible (write only)."),
  header_source: z
    .string()
    .optional()
    .describe("Content to write to the .h file. Omit to leave it unchanged (write only)."),
  expected_stamp: z
    .object({ mtimeMs: z.number(), size: z.number() })
    .optional()
    .describe("Optional file stamp from read/list_methods/read_method to reject stale writes or patches."),
};

function resolveStPath(lcpPath: string, className: string): { stPath: string } | { error: string } {
  let lcpInfo;
  try {
    lcpInfo = parseLcp(lcpPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { error: `Failed to parse .lcp: ${msg}` };
  }

  for (const cf of lcpInfo.classFiles) {
    if (!cf.absPath.endsWith(".st") || !existsSync(cf.absPath)) continue;
    try {
      const info = parseStClass(cf.absPath);
      if (info.name === className) return { stPath: cf.absPath };
    } catch {
      /* skip */
    }
  }

  const available = lcpInfo.classFiles
    .filter((f) => f.absPath.endsWith(".st") && existsSync(f.absPath))
    .map((f) => {
      try {
        return parseStClass(f.absPath).name;
      } catch {
        return null;
      }
    })
    .filter((x): x is string => x !== null);
  return { error: `Class "${className}" not found.\nAvailable classes: ${available.join(", ")}` };
}

function validateLatin1(s: string): { ok: boolean; offending?: { char: string; code: number; index: number }[] } {
  const offending: { char: string; code: number; index: number }[] = [];
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > 0xff) {
      offending.push({ char: s[i]!, code, index: i });
      if (offending.length >= 10) break;
    }
  }
  return {
    ok: offending.length === 0,
    offending: offending.length > 0 ? offending : undefined,
  };
}

function formatLatin1Error(label: string, s: string): ReturnType<typeof fail> | null {
  const validation = validateLatin1(s);
  if (validation.ok) return null;
  const details = validation.offending!.map((o) => `'${o.char}' (code: ${o.code}) at index ${o.index}`).join(", ");
  return fail(`${label} contains non-latin1 characters.`, [
    "Make sure all characters are representable in ISO-8859-1 (latin1). Offending characters: " + details,
  ]);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

export interface PatchEdit {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

export async function classSourceHandler(args: {
  action: "read" | "write" | "list_methods" | "read_method" | "patch";
  class_name: string;
  lcp_path?: string;
  include_header?: boolean;
  method_name?: string;
  target?: "st" | "h";
  edits?: PatchEdit[];
  source?: string;
  header_source?: string;
  expected_stamp?: { mtimeMs: number; size: number };
}) {
  const resolved = resolveLcpPath(args.lcp_path);
  if ("error" in resolved) {
    return fail(resolved.error, ["Select a project first using select_project or specify lcp_path."]);
  }

  const found = resolveStPath(resolved.path, args.class_name);
  if ("error" in found) {
    return fail(found.error, ["Make sure the class name is typed correctly."]);
  }
  const { stPath } = found;

  if (args.action === "read") {
    const result: { ok: boolean; [key: string]: unknown } = {
      ok: true,
      className: args.class_name,
      stPath,
      stamp: stampFile(stPath),
      source: readFileSync(stPath, "latin1"),
    };
    if (args.include_header) {
      const hPath = stPath.replace(/\.st$/, ".h");
      if (existsSync(hPath)) {
        result.hPath = hPath;
        result.headerSource = readFileSync(hPath, "latin1");
      }
    }
    return respond(result);
  }

  if (args.action === "list_methods") {
    const raw = readFileSync(stPath, "latin1");
    const methods = parseStMethods(raw);
    return respond({
      ok: true,
      className: args.class_name,
      stPath,
      stamp: stampFile(stPath),
      totalLines: raw.split(/\r?\n/).length,
      methods,
    });
  }

  if (args.action === "read_method") {
    if (!args.method_name?.trim()) {
      return fail("method_name is required for action 'read_method'", [
        "Pass method_name (e.g. 'Background' or 'Class::Background'), or call list_methods first.",
      ]);
    }
    const raw = readFileSync(stPath, "latin1");
    const extracted = extractStMethod(raw, args.method_name);
    if (!extracted) {
      const available = parseStMethods(raw).map((m) => m.name);
      return fail(`Method "${args.method_name}" not found in class "${args.class_name}".`, [
        available.length ? `Available methods: ${available.join(", ")}` : "No method bodies found in this .st file.",
      ]);
    }
    return respond({
      ok: true,
      className: args.class_name,
      stPath,
      stamp: stampFile(stPath),
      method: extracted.method,
      source: extracted.source,
    });
  }

  const targetKind = args.action === "patch" ? (args.target ?? "st") : "st";
  const targetPath = targetKind === "h" ? stPath.replace(/\.st$/, ".h") : stPath;
  if (args.action === "patch" && !existsSync(targetPath)) {
    return fail(`Target file not found: ${targetPath}`, ["Verify the .h file exists for this class."]);
  }

  if (args.expected_stamp) {
    try {
      assertUnchanged({ path: targetPath, ...args.expected_stamp });
    } catch (error) {
      if (error instanceof FileChangedError) {
        return fail(error.message, ["Re-read the class or method source and pass the new stamp before editing."]);
      }
      throw error;
    }
  }

  if (isProcessRunning("Lasal2.exe")) {
    return fail("CLASS 2 IDE is open.", [
      "Close the CLASS 2 IDE manually or run manage_class2 close before writing to Structured Text class files.",
    ]);
  }

  if (args.action === "patch") {
    if (!args.edits || args.edits.length === 0) {
      return fail("edits is required for action 'patch'", ["Provide at least one { old_text, new_text } edit."]);
    }

    const existing = readFileSync(targetPath, "latin1");
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const totalLinesBefore = existing.split(/\r?\n/).length;
    let next = existing;

    for (let i = 0; i < args.edits.length; i++) {
      const edit = args.edits[i]!;
      const latin1Err = formatLatin1Error(`Edit #${i + 1} new_text`, edit.new_text);
      if (latin1Err) return latin1Err;

      const oldNorm = edit.old_text.replace(/\r\n/g, "\n").replace(/\n/g, eol);
      const newNorm = edit.new_text.replace(/\r\n/g, "\n").replace(/\n/g, eol);

      const matches = countOccurrences(next, oldNorm);
      if (matches === 0) {
        return fail(`Edit #${i + 1}: old_text not found in ${targetPath}`, [
          "Re-read the method or class source and provide an exact snippet.",
        ]);
      }
      if (matches > 1 && !edit.replace_all) {
        return fail(
          `Edit #${i + 1}: old_text matched ${matches} times; provide more surrounding context or set replace_all: true`,
          ["Include additional surrounding lines in old_text so the match is unique."],
        );
      }

      if (edit.replace_all) {
        next = next.split(oldNorm).join(newNorm);
      } else {
        const idx = next.indexOf(oldNorm);
        next = next.slice(0, idx) + newNorm + next.slice(idx + oldNorm.length);
      }
    }

    const finalErr = formatLatin1Error("Patched output", next);
    if (finalErr) return finalErr;

    try {
      writeFileSync(targetPath, next, "latin1");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(`Failed to write ${targetPath}: ${msg}`, []);
    }

    return respond({
      ok: true,
      className: args.class_name,
      target: targetKind,
      path: targetPath,
      stamp: stampFile(targetPath),
      editsApplied: args.edits.length,
      totalLinesBefore,
      totalLinesAfter: next.split(/\r?\n/).length,
    });
  }

  // write
  if (!args.source) {
    return fail("source is required for action 'write'", ["Provide the source parameter."]);
  }

  const sourceErr = formatLatin1Error("Source", args.source);
  if (sourceErr) return sourceErr;

  if (args.header_source !== undefined) {
    const headerErr = formatLatin1Error("Header source", args.header_source);
    if (headerErr) return headerErr;
  }

  const result: { ok: boolean; [key: string]: unknown } = { ok: true, className: args.class_name, stPath };
  try {
    writeFileSync(stPath, args.source, "latin1");
    result.stWritten = true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(`Failed to write .st file: ${msg}`, []);
  }

  if (args.header_source !== undefined) {
    const hPath = stPath.replace(/\.st$/, ".h");
    try {
      writeFileSync(hPath, args.header_source, "latin1");
      result.hPath = hPath;
      result.hWritten = true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      result.hError = `Failed to write .h file: ${msg}`;
    }
  }

  return respond(result);
}
