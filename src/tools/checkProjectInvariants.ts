import { existsSync, readFileSync } from "fs";
import { basename, dirname } from "path";
import { z } from "zod";
import { isStClassFile, parseLcp, parseStClass } from "../utils/lasalXml.js";
import { resolveLcpPath } from "../utils/resolvePaths.js";
import { fail, respond } from "../utils/respond.js";
import { runGuidValidation } from "./validateGuids.js";

export const checkProjectInvariantsSchema = {
  lcp_path: z
    .string()
    .optional()
    .describe("Absolute path to the .lcp file. Omit to use the currently selected project."),
  class_names: z
    .array(z.string())
    .optional()
    .describe("Limit file/C++/encoding checks to these class names (plus project manifest & network files)."),
  class_prefix: z
    .array(z.string())
    .optional()
    .describe(
      "Limit file/C++/encoding checks to classes whose name or folder starts with these prefixes (case-insensitive).",
    ),
  check_guids: z
    .boolean()
    .optional()
    .default(true)
    .describe("Run a read-only duplicate GUID and @CT_ CRC-32 hash scan across the station. Default true."),
};

export interface InvariantIssue {
  rule:
    | "manifest_missing_file"
    | "cpp_prefix"
    | "utf8_bom"
    | "non_latin1_smart_punct"
    | "line_endings_lf"
    | "guid_collision"
    | "ct_hash_uninitialized";
  severity: "error" | "warning";
  file: string;
  message: string;
}

const SMART_PUNCT_SEQUENCES: Array<{ label: string; bytes: [number, number, number] }> = [
  { label: "en-dash (U+2013)", bytes: [0xe2, 0x80, 0x93] },
  { label: "em-dash (U+2014)", bytes: [0xe2, 0x80, 0x94] },
  { label: "left single quote (U+2018)", bytes: [0xe2, 0x80, 0x98] },
  { label: "right single quote (U+2019)", bytes: [0xe2, 0x80, 0x99] },
  { label: "left double quote (U+201C)", bytes: [0xe2, 0x80, 0x9c] },
  { label: "right double quote (U+201D)", bytes: [0xe2, 0x80, 0x9d] },
];

function hasUtf8Bom(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function findSmartPunctuation(buf: Buffer): string | null {
  for (let i = 0; i <= buf.length - 3; i++) {
    if (buf[i] !== 0xe2 || buf[i + 1] !== 0x80) continue;
    const b2 = buf[i + 2];
    const match = SMART_PUNCT_SEQUENCES.find((s) => s.bytes[2] === b2);
    if (match) return match.label;
  }
  return null;
}

function hasBareLf(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) {
      return true;
    }
  }
  return false;
}

function checkTextFile(filePath: string, issues: InvariantIssue[]): void {
  const buf = readFileSync(filePath);
  if (hasUtf8Bom(buf)) {
    issues.push({
      rule: "utf8_bom",
      severity: "error",
      file: filePath,
      message: "File starts with a UTF-8 BOM (0xEF 0xBB 0xBF); LASAL project files must be BOM-free ISO-8859-1.",
    });
  }
  const smartPunct = findSmartPunctuation(buf);
  if (smartPunct) {
    issues.push({
      rule: "non_latin1_smart_punct",
      severity: "error",
      file: filePath,
      message: `Contains UTF-8 ${smartPunct} byte sequence; use ASCII/latin1 characters only.`,
    });
  }
  if (hasBareLf(buf)) {
    issues.push({
      rule: "line_endings_lf",
      severity: "warning",
      file: filePath,
      message: "Contains bare LF (\\n) line endings; LASAL CLASS 2 expects CRLF (\\r\\n).",
    });
  }
}

export async function checkProjectInvariantsHandler(args: {
  lcp_path?: string;
  class_names?: string[];
  class_prefix?: string[];
  check_guids?: boolean;
}) {
  const resolved = resolveLcpPath(args.lcp_path);
  if ("error" in resolved) {
    return fail(resolved.error, ["Select a project first using select_project or specify lcp_path."]);
  }

  let lcpInfo;
  try {
    lcpInfo = parseLcp(resolved.path);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(`Failed to parse .lcp: ${msg}`, []);
  }

  const nameFilter = args.class_names?.length ? new Set(args.class_names) : null;
  const prefixes = args.class_prefix?.length ? args.class_prefix.map((p) => p.toLowerCase()) : null;
  const matchesScope = (name: string): boolean => {
    if (nameFilter && !nameFilter.has(name)) return false;
    if (prefixes && !prefixes.some((p) => name.toLowerCase().startsWith(p))) return false;
    return true;
  };

  const issues: InvariantIssue[] = [];
  const checkedFiles = new Set<string>();

  const checkOnce = (filePath: string) => {
    if (checkedFiles.has(filePath)) return;
    checkedFiles.add(filePath);
    checkTextFile(filePath, issues);
  };

  // Always check .lcp manifest itself
  checkOnce(resolved.path);

  // Track which class directories match scope so companion .h / .c / .cpp files get checked
  const scopedClassDirs = new Set<string>();
  const classFilesInScope: string[] = [];

  for (const cf of lcpInfo.classFiles) {
    if (!existsSync(cf.absPath)) {
      if (!nameFilter && !prefixes) {
        issues.push({
          rule: "manifest_missing_file",
          severity: "error",
          file: cf.absPath,
          message: `File registered in .lcp <ClassFiles> does not exist: ${cf.relativePath}`,
        });
      }
      continue;
    }

    if (cf.absPath.toLowerCase().endsWith(".st") && isStClassFile(cf.absPath)) {
      try {
        const info = parseStClass(cf.absPath);
        if (!matchesScope(info.name)) continue;
        scopedClassDirs.add(dirname(cf.absPath));
        classFilesInScope.push(cf.absPath);
        const hPath = cf.absPath.replace(/\.st$/i, ".h");
        if (existsSync(hPath)) classFilesInScope.push(hPath);
      } catch {
        if (!nameFilter && !prefixes) classFilesInScope.push(cf.absPath);
      }
    } else if (!nameFilter && !prefixes) {
      classFilesInScope.push(cf.absPath);
    } else if (scopedClassDirs.has(dirname(cf.absPath)) || matchesScope(basename(dirname(cf.absPath)))) {
      classFilesInScope.push(cf.absPath);
    }
  }

  for (const cf of lcpInfo.classFiles) {
    if (!existsSync(cf.absPath)) continue;
    const inScope =
      classFilesInScope.includes(cf.absPath) ||
      scopedClassDirs.has(dirname(cf.absPath)) ||
      (!nameFilter && !prefixes) ||
      matchesScope(basename(dirname(cf.absPath)));
    if (!inScope) continue;

    const lower = cf.absPath.toLowerCase();
    if (lower.endsWith(".c") || lower.endsWith(".cpp")) {
      const base = basename(cf.absPath);
      if (!base.startsWith("C_")) {
        issues.push({
          rule: "cpp_prefix",
          severity: "error",
          file: cf.absPath,
          message: `C/C++ file '${base}' must be prefixed with 'C_' to avoid .lob object-file collision with its .st class.`,
        });
      }
    }

    if (lower.endsWith(".st") || lower.endsWith(".h")) {
      checkOnce(cf.absPath);
    }
  }

  for (const nf of lcpInfo.networkFiles) {
    if (!existsSync(nf.absPath)) {
      issues.push({
        rule: "manifest_missing_file",
        severity: "error",
        file: nf.absPath,
        message: `Network file registered in .lcp <NetworkFiles> does not exist: ${nf.relativePath}`,
      });
      continue;
    }
    checkOnce(nf.absPath);
  }

  if (args.check_guids !== false) {
    const guidRes = runGuidValidation(resolved.path, false);
    for (const collision of guidRes.collisions) {
      const inScope = !nameFilter && !prefixes ? true : collision.elements.some((e) => matchesScope(e.className));
      if (!inScope) continue;
      const targets = collision.elements
        .map((e) => `${e.className}${e.channelName ? `.${e.channelName}` : ""}`)
        .join(", ");
      issues.push({
        rule: "guid_collision",
        severity: "error",
        file: collision.elements[0]?.file ?? resolved.path,
        message: `Duplicate GUID ${collision.guid} shared by: ${targets}. Run validate_guids to resolve.`,
      });
    }
    for (const fix of guidRes.ctHashFixes) {
      if ((nameFilter || prefixes) && !matchesScope(fix.className)) continue;
      issues.push({
        rule: "ct_hash_uninitialized",
        severity: "error",
        file: fix.file,
        message: `@CT_ hash mismatch in ${fix.className} for "${fix.name}": TO_UDINT(${fix.oldHash}) != expected TO_UDINT(${fix.newHash}). Run validate_guids to repair.`,
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === "error").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;

  return respond({
    ok: errorCount === 0,
    lcpPath: resolved.path,
    filesChecked: checkedFiles.size,
    errorCount,
    warningCount,
    issues,
  });
}
