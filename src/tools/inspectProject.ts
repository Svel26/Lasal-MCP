import { existsSync } from "fs";
import { z } from "zod";
import {
  parseLcp,
  parseStClass,
  parseLcn,
  isStClassFile,
  type LcpInfo,
  type StClassInfo,
  type LcnInfo,
} from "../utils/lasalXml.js";
import { resolveLcpPath } from "../utils/resolvePaths.js";

export const inspectProjectSchema = {
  lcp_path: z
    .string()
    .optional()
    .describe("Absolute path to the .lcp file. Omit to use the currently selected project."),
  class_names: z
    .array(z.string())
    .optional()
    .describe(
      "Return full channel details only for these class names. Omit to get a summary of all classes (name + channel counts). " +
        "Use this to drill into specific classes after the initial summary.",
    ),
  class_prefix: z
    .array(z.string())
    .optional()
    .describe(
      "Filter classes to those whose name starts with any of these prefixes (case-insensitive). Applies to both summary and detail output.",
    ),
  include_networks: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include network objects in the output. Default false to keep output small."),
  network_names: z
    .array(z.string())
    .optional()
    .describe("Return only networks matching these names (case-insensitive). Implies include_networks: true."),
  include_connections: z
    .boolean()
    .optional()
    .default(false)
    .describe("Include network connections in the output (requires include_networks). Default false."),
};

export async function inspectProjectHandler(args: {
  lcp_path?: string;
  class_names?: string[];
  class_prefix?: string[];
  include_networks?: boolean;
  network_names?: string[];
  include_connections?: boolean;
}) {
  const resolved = resolveLcpPath(args.lcp_path);
  if ("error" in resolved) {
    return { content: [{ type: "text" as const, text: resolved.error }], isError: true };
  }

  let lcpInfo: LcpInfo;
  try {
    lcpInfo = parseLcp(resolved.path);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      content: [{ type: "text" as const, text: `Failed to parse .lcp: ${msg}` }],
      isError: true,
    };
  }

  const filterNames = args.class_names?.length ? new Set(args.class_names) : null;
  const prefixes = args.class_prefix?.length ? args.class_prefix.map((p) => p.toLowerCase()) : null;
  const matchesClassScope = (name: string): boolean => {
    if (filterNames && !filterNames.has(name)) return false;
    if (prefixes && !prefixes.some((p) => name.toLowerCase().startsWith(p))) return false;
    return true;
  };

  // Parse class definitions
  const classErrors: string[] = [];
  const projectSources: string[] = [];
  const parsedClasses: Array<StClassInfo & { stPath: string; hPath: string }> = [];
  const allClassesSummary: Array<{ name: string; revision?: string; servers: number; clients: number }> = [];
  let totalClasses = 0;

  for (const cf of lcpInfo.classFiles) {
    if (!cf.absPath.endsWith(".st") || !existsSync(cf.absPath)) continue;
    // Project-level sources share the <ClassFiles> list but are not classes.
    if (!isStClassFile(cf.absPath)) {
      projectSources.push(cf.relativePath);
      continue;
    }
    totalClasses++;
    try {
      const info = parseStClass(cf.absPath);
      if (!matchesClassScope(info.name)) continue;
      if (filterNames) {
        const hPath = cf.absPath.replace(/\.st$/, ".h");
        parsedClasses.push({ ...info, stPath: cf.absPath, hPath });
      } else {
        allClassesSummary.push({
          name: info.name,
          revision: info.revision,
          servers: info.servers.length,
          clients: info.clients.length,
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      classErrors.push(`${cf.relativePath}: ${msg}`);
    }
  }

  // Build class output: summary (no class_names) vs full detail (with class_names)
  const classesOutput: unknown[] = filterNames
    ? parsedClasses.map((c) => ({
        name: c.name,
        revision: c.revision,
        stPath: c.stPath,
        hPath: c.hPath,
        taskTypes: { cyclic: c.cyclicTask, realtime: c.realtimeTask, background: c.backgroundTask },
        servers: c.servers.map((s) => ({
          name: s.name,
          visualized: s.visualized,
          initialize: s.initialize,
          defValue: s.defValue,
          writeProtected: s.writeProtected,
          retentive: s.retentive,
          ...(s.comment ? { comment: s.comment } : {}),
        })),
        clients: c.clients.map((cl) => ({
          name: cl.name,
          required: cl.required,
          internal: cl.internal,
          ...(cl.comment ? { comment: cl.comment } : {}),
        })),
      }))
    : allClassesSummary;

  const result: Record<string, unknown> = {
    projectName: lcpInfo.projectName,
    lcpPath: lcpInfo.lcpPath,
    projectDir: lcpInfo.projectDir,
    totalClasses,
    ...(prefixes || filterNames ? { matchedClasses: classesOutput.length } : {}),
    ...(projectSources.length ? { projectSources: projectSources.length } : {}),
    totalNetworks: lcpInfo.networkFiles.length,
    ...(filterNames ? { classDetail: classesOutput } : { classSummary: classesOutput }),
  };

  // Networks (optional)
  const networkFilter = args.network_names?.length ? new Set(args.network_names.map((n) => n.toLowerCase())) : null;
  const includeNetworks = Boolean(args.include_networks) || networkFilter !== null;
  if (includeNetworks) {
    const networks: Array<LcnInfo> = [];
    const networkErrors: string[] = [];
    for (const nf of lcpInfo.networkFiles) {
      if (!existsSync(nf.absPath)) continue;
      try {
        const parsed = parseLcn(nf.absPath);
        if (networkFilter && !networkFilter.has(parsed.name.toLowerCase())) continue;
        networks.push(parsed);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        networkErrors.push(`${nf.relativePath}: ${msg}`);
      }
    }
    if (networkFilter) {
      result.matchedNetworks = networks.length;
    }
    result.networks = networks.map((n) => ({
      name: n.name,
      lcnPath: n.lcnPath,
      objects: n.objects.map((o) => ({
        name: o.name,
        className: o.className,
        ...(Object.keys(o.channelValues).length ? { channelValues: o.channelValues } : {}),
      })),
      ...(args.include_connections
        ? {
            connections: n.connections.map((c) => ({
              source: c.source,
              destination: c.destination,
              ...(c.remote ? { remote: true, station: c.station } : {}),
            })),
          }
        : {}),
    }));
    if (networkErrors.length) result.networkParseErrors = networkErrors;
  }

  if (classErrors.length) result.classParseErrors = classErrors;

  const json = JSON.stringify(result, null, 2);
  const MAX_RESPONSE_CHARS = 100_000;
  if (json.length > MAX_RESPONSE_CHARS) {
    result.truncationWarning = `Response truncated from ${json.length} to ${MAX_RESPONSE_CHARS} chars. Use class_names filter or disable include_networks/include_connections to narrow results.`;
    const truncated = json.slice(0, MAX_RESPONSE_CHARS) + "\n... (truncated)";
    return { content: [{ type: "text" as const, text: truncated }] };
  }
  return {
    content: [{ type: "text" as const, text: json }],
  };
}
