import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname, basename } from "path";
import { XMLParser } from "fast-xml-parser";
import { randomUUID } from "crypto";

// ─── ISO-8859-1 I/O ─────────────────────────────────────────────────────────

export function readLatin1(path: string): string {
  return readFileSync(path, "latin1");
}

export function writeLatin1(path: string, content: string): void {
  writeFileSync(path, content, "latin1");
}

// ─── XML Parser (read-only) ──────────────────────────────────────────────────

// Tags that can appear multiple times as siblings
const ALWAYS_ARRAY = new Set(["File", "Server", "Client", "Object", "Connection", "RemoteObject", "Folder"]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  isArray: (name, jpath) => {
    if (ALWAYS_ARRAY.has(name)) return true;
    const path = String(jpath);
    // <Network> inside <Networks> (sub-networks of objects) can be multiple
    if (name === "Network" && path.endsWith(".Networks.Network")) return true;
    // <Class> inside SigmatekFolders
    if (name === "Class" && path.includes("SigmatekFolders")) return true;
    return false;
  },
  parseAttributeValue: false, // keep everything as strings
});

// ─── GUID helper ─────────────────────────────────────────────────────────────

export function newGuid(): string {
  return `{${randomUUID().toUpperCase()}}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// .lcp parsing
// ─────────────────────────────────────────────────────────────────────────────

export interface LcpClassEntry {
  relativePath: string;
  absPath: string;
}
export interface LcpNetworkEntry {
  relativePath: string;
  absPath: string;
}

export interface LcpInfo {
  projectName: string;
  lcpPath: string;
  projectDir: string;
  classFiles: LcpClassEntry[];
  networkFiles: LcpNetworkEntry[];
  classDir: string;
  networkDir: string;
}

export function parseLcp(lcpPath: string): LcpInfo {
  const raw = readLatin1(lcpPath);
  const doc = parser.parse(raw);
  const proj = doc.Project ?? {};
  const projectDir = dirname(lcpPath);

  function abs(rel: string) {
    return resolve(projectDir, rel.replace(/\\/g, "/"));
  }

  const classFiles: LcpClassEntry[] = [];
  const rawClassFiles = (proj.ClassFiles?.File ?? []) as Array<Record<string, string>>;
  for (const f of rawClassFiles) {
    if (f?.["@_Path"]) classFiles.push({ relativePath: f["@_Path"], absPath: abs(f["@_Path"]) });
  }

  const networkFiles: LcpNetworkEntry[] = [];
  const rawNetworkFiles = (proj.NetworkFiles?.File ?? []) as Array<Record<string, string>>;
  for (const f of rawNetworkFiles) {
    if (f?.["@_Path"]) networkFiles.push({ relativePath: f["@_Path"], absPath: abs(f["@_Path"]) });
  }

  const dirs = proj.Options?.Directories ?? {};
  const classDir = abs(dirs["@_Class"] ?? ".\\Class\\");
  const networkDir = abs(dirs["@_Network"] ?? ".\\Network\\");

  return {
    projectName: proj["@_Name"] ?? basename(lcpPath, ".lcp"),
    lcpPath,
    projectDir,
    classFiles,
    networkFiles,
    classDir,
    networkDir,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// .st parsing  (extract (*! … !*) XML block → parse channels)
// ─────────────────────────────────────────────────────────────────────────────

export interface ServerChannel {
  name: string;
  guid: string;
  visualized: boolean;
  initialize: boolean;
  defValue?: string;
  writeProtected: boolean;
  retentive: string;
  comment?: string;
}

export interface ClientChannel {
  name: string;
  required: boolean;
  internal: boolean;
  comment?: string;
}

export interface StClassInfo {
  name: string;
  revision?: string;
  guid?: string;
  cyclicTask: boolean;
  realtimeTask: boolean;
  backgroundTask: boolean;
  servers: ServerChannel[];
  clients: ClientChannel[];
}

function extractStBlock(content: string): { pre: string; xml: string; post: string } {
  const si = content.indexOf("(*!");
  if (si < 0) throw new Error("No (*! declaration block found in .st file");

  // Scan forward from after "(*!" tracking nested (* *) pairs to find the
  // matching *) for this opener. This prevents a plain (* comment *) earlier
  // in the XML payload or a *) inside a string from breaking extraction.
  let depth = 1;
  let pos = si + 3;
  while (pos < content.length - 1) {
    if (content[pos] === "(" && content[pos + 1] === "*") {
      depth++;
      pos += 2;
    } else if (content[pos] === "*" && content[pos + 1] === ")") {
      depth--;
      if (depth === 0) {
        const xml = content.slice(si + 3, pos);
        // Validate: the extracted content must contain at least one XML tag
        if (!/<\w/.test(xml)) {
          throw new Error("Extracted (*! ... *) block does not contain valid XML");
        }
        return {
          pre: content.slice(0, si + 3),
          xml,
          post: content.slice(pos),
        };
      }
      pos += 2;
    } else {
      pos++;
    }
  }
  throw new Error("No closing *) found for (*! block in .st file");
}

export function parseStClass(stPath: string): StClassInfo {
  const raw = readLatin1(stPath);
  const { xml } = extractStBlock(raw);
  const doc = parser.parse(xml);
  // Class is the root element (single, not array)
  const cls = doc.Class ?? {};
  // Channels is a single element containing Server[] and Client[]
  const channels = cls.Channels ?? {};

  const servers: ServerChannel[] = [];
  for (const s of toArray(channels.Server)) {
    servers.push({
      name: s["@_Name"] ?? "",
      guid: s["@_GUID"] ?? newGuid(),
      visualized: s["@_Visualized"] === "true",
      initialize: s["@_Initialize"] === "true",
      defValue: s["@_DefValue"],
      writeProtected: s["@_WriteProtected"] === "true",
      retentive: s["@_Retentive"] ?? "false",
      comment: s["@_Comment"],
    });
  }

  const clients: ClientChannel[] = [];
  for (const c of toArray(channels.Client)) {
    clients.push({
      name: c["@_Name"] ?? "",
      required: c["@_Required"] === "true",
      internal: c["@_Internal"] === "true",
      comment: c["@_Comment"],
    });
  }

  return {
    name: cls["@_Name"] ?? basename(stPath, ".st"),
    revision: cls["@_Revision"],
    guid: cls["@_GUID"],
    cyclicTask: cls["@_CyclicTask"] === "true",
    realtimeTask: cls["@_RealtimeTask"] === "true",
    backgroundTask: cls["@_BackgroundTask"] === "true",
    servers,
    clients,
  };
}

/**
 * A class .st carries a `(*! ... *)` declaration block; project-level source
 * files (e.g. `Source/code/*.st`, registered in the same <ClassFiles> list)
 * do not and must not be parsed as classes.
 */
export function isStClassFile(stPath: string): boolean {
  try {
    return readLatin1(stPath).includes("(*!");
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// .lcn parsing
// ─────────────────────────────────────────────────────────────────────────────
export interface LcnObject {
  name: string;
  guid?: string;
  className: string;
  position?: string;
  channelValues: Record<string, string>; // channel name → init value
}

export interface LcnConnection {
  source: string; // "ObjName.ClientName"
  destination: string; // "ObjName.ServerName"
  remote?: boolean;
  station?: string;
}

export interface LcnInfo {
  name: string;
  lcnPath: string;
  objects: LcnObject[]; // flat list (top-level + nested sub-objects)
  connections: LcnConnection[];
}

function toArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function collectObjects(components: Record<string, unknown> | Array<Record<string, unknown>> | undefined): LcnObject[] {
  const result: LcnObject[] = [];
  for (const obj of toArray(components)) {
    const channels = obj.Channels as Record<string, unknown> | undefined;
    const channelValues: Record<string, string> = {};
    for (const sv of toArray(channels?.Server as Record<string, string> | Array<Record<string, string>> | undefined)) {
      if (sv?.["@_Value"] && sv?.["@_Name"]) channelValues[sv["@_Name"]] = sv["@_Value"];
    }
    for (const cl of toArray(channels?.Client as Record<string, string> | Array<Record<string, string>> | undefined)) {
      if (cl?.["@_Value"] && cl?.["@_Name"]) channelValues[cl["@_Name"]] = cl["@_Value"];
    }
    result.push({
      name: String(obj["@_Name"] ?? ""),
      guid: obj["@_GUID"] as string | undefined,
      className: String(obj["@_Class"] ?? ""),
      position: obj["@_Position"] as string | undefined,
      channelValues,
    });
    // recurse into sub-networks (Network may be array or single)
    const networks = obj.Networks as Record<string, unknown> | undefined;
    for (const subNet of toArray(
      networks?.Network as Record<string, unknown> | Array<Record<string, unknown>> | undefined,
    )) {
      const comps = subNet?.Components as Record<string, unknown> | undefined;
      result.push(
        ...collectObjects(comps?.Object as Record<string, unknown> | Array<Record<string, unknown>> | undefined),
      );
    }
  }
  return result;
}

function collectConnections(network: Record<string, unknown>): LcnConnection[] {
  const result: LcnConnection[] = [];
  const connections = network.Connections as Record<string, unknown> | undefined;
  for (const conn of toArray(
    connections?.Connection as Record<string, string> | Array<Record<string, string>> | undefined,
  )) {
    result.push({
      source: conn?.["@_Source"] ?? "",
      destination: conn?.["@_Destination"] ?? "",
      remote: !!conn?.["@_Station"],
      station: conn?.["@_Station"],
    });
  }
  // recurse into sub-networks inside objects
  const comps = network.Components as Record<string, unknown> | undefined;
  for (const obj of toArray(comps?.Object as Record<string, unknown> | Array<Record<string, unknown>> | undefined)) {
    const networks = obj?.Networks as Record<string, unknown> | undefined;
    for (const subNet of toArray(
      networks?.Network as Record<string, unknown> | Array<Record<string, unknown>> | undefined,
    )) {
      if (subNet) {
        result.push(...collectConnections(subNet));
      }
    }
  }
  return result;
}

export function parseLcn(lcnPath: string): LcnInfo {
  const raw = readLatin1(lcnPath);
  const doc = parser.parse(raw);
  // Network is the root element (single, not array)
  const net = doc.Network ?? {};

  return {
    name: net["@_Name"] ?? basename(lcnPath, ".lcn"),
    lcnPath,
    objects: collectObjects(toArray(net.Components?.Object)),
    connections: collectConnections(net),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// .st string editing  (targeted, preserves formatting + encoding)
// ─────────────────────────────────────────────────────────────────────────────

function editStBlock(stPath: string, editFn: (xml: string) => string): void {
  const raw = readLatin1(stPath);
  const { pre, xml, post } = extractStBlock(raw);
  const newXml = editFn(xml);
  writeLatin1(stPath, pre + newXml + post);
}

function serverLineRegex(name: string): RegExp {
  return new RegExp(`[ \\t]*<Server\\s+[^>]*Name\\s*=\\s*"${escapeRe(name)}"[^>]*\\/>\\s*\\r?\\n?`, "s");
}

function clientLineRegex(name: string): RegExp {
  return new RegExp(`[ \\t]*<Client\\s+[^>]*Name\\s*=\\s*"${escapeRe(name)}"[^>]*\\/>\\s*\\r?\\n?`, "s");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serverXmlLine(s: ServerChannel, indent: string, eol = "\n"): string {
  let line = `${indent}<Server Name="${s.name}" GUID="${s.guid}" Visualized="${s.visualized}" Initialize="${s.initialize}"`;
  if (s.defValue !== undefined) line += ` DefValue="${s.defValue}"`;
  line += ` WriteProtected="${s.writeProtected}" Retentive="${s.retentive}"`;
  if (s.comment) line += ` Comment="${s.comment}"`;
  line += "/>" + eol;
  return line;
}

function clientXmlLine(c: ClientChannel, indent: string, eol = "\n"): string {
  let line = `${indent}<Client Name="${c.name}" Required="${c.required}" Internal="${c.internal}"`;
  if (c.comment) line += ` Comment="${c.comment}"`;
  line += "/>" + eol;
  return line;
}

function detectChannelsIndent(xml: string): string {
  const m = xml.match(/(\t+)<(?:Server|Client)\s+Name/);
  return m?.[1] ?? "\t\t";
}

export function addServerToSt(stPath: string, server: Omit<ServerChannel, "guid"> & { guid?: string }): void {
  const ch = { ...server, guid: server.guid ?? newGuid() } as ServerChannel;
  editStBlock(stPath, (xml) => {
    const indent = detectChannelsIndent(xml);
    const eol = xml.includes("\r\n") ? "\r\n" : "\n";
    const line = serverXmlLine(ch, indent, eol);
    // Replace `(closingIndent)</Channels>` preserving the closing tag's own indent
    return xml.replace(/([ \t]*)<\/Channels>/, (_, closingIndent) => line + closingIndent + "</Channels>");
  });
}

export function removeServerFromSt(stPath: string, name: string): void {
  editStBlock(stPath, (xml) => xml.replace(serverLineRegex(name), ""));
}

export function renameServerInSt(stPath: string, oldName: string, newName: string): void {
  editStBlock(stPath, (xml) => {
    const re = new RegExp(`(<Server\\s+Name\\s*=\\s*")${escapeRe(oldName)}"`, "");
    return xml.replace(re, `$1${newName}"`);
  });
}

export function addClientToSt(stPath: string, client: ClientChannel): void {
  editStBlock(stPath, (xml) => {
    const indent = detectChannelsIndent(xml);
    const eol = xml.includes("\r\n") ? "\r\n" : "\n";
    const line = clientXmlLine(client, indent, eol);
    return xml.replace(/([ \t]*)<\/Channels>/, (_, closingIndent) => line + closingIndent + "</Channels>");
  });
}

export function removeClientFromSt(stPath: string, name: string): void {
  editStBlock(stPath, (xml) => xml.replace(clientLineRegex(name), ""));
}

export function renameClientInSt(stPath: string, oldName: string, newName: string): void {
  editStBlock(stPath, (xml) => {
    const re = new RegExp(`(<Client\\s+Name\\s*=\\s*")${escapeRe(oldName)}"`, "");
    return xml.replace(re, `$1${newName}"`);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// .lcn cascade edits  (rename/remove channel references + connections)
// ─────────────────────────────────────────────────────────────────────────────

// Applies editFn to each <Object ... Class="className" ...> block in the lcn content.
// editFn receives the inner content between <Object ...> and </Object> and returns it modified.
function editObjectsOfClass(content: string, className: string, editFn: (objectBlock: string) => string): string {
  // We match the Class attribute value in the opening <Object tag
  // then capture up to the matching </Object>
  // Strategy: find each occurrence, replace in-place

  let result = content;
  let searchFrom = 0;

  while (true) {
    // Find the next <Object...> tag with this class
    const objTagRe = new RegExp(
      `<Object(?=[^>]*\\bClass\\s*=\\s*"${escapeRe(className)}"[^>]*)([^>]*)>`,
      "s", // dotAll
    );

    const searchStr = result.slice(searchFrom);
    const match = objTagRe.exec(searchStr);
    if (!match) break;

    const matchStart = searchFrom + match.index;
    const tagEnd = matchStart + match[0].length;

    // find the matching </Object>
    let depth = 1;
    let pos = tagEnd;
    while (depth > 0 && pos < result.length) {
      const openIdx = result.indexOf("<Object", pos);
      const closeIdx = result.indexOf("</Object>", pos);
      if (closeIdx < 0) break;
      if (openIdx >= 0 && openIdx < closeIdx) {
        depth++;
        pos = openIdx + 7;
      } else {
        depth--;
        if (depth === 0) {
          // [matchStart .. closeIdx + 9] is the full <Object>...</Object>
          const fullBlock = result.slice(matchStart, closeIdx + 9);
          const inner = fullBlock.slice(match[0].length, fullBlock.length - 9);
          const newInner = editFn(inner);
          const newBlock = fullBlock.slice(0, match[0].length) + newInner + "</Object>";
          result = result.slice(0, matchStart) + newBlock + result.slice(closeIdx + 9);
          searchFrom = matchStart + newBlock.length;
        } else {
          pos = closeIdx + 9;
        }
      }
    }
    if (depth > 0) break; // safety: unmatched tag
  }
  return result;
}

export function cascadeRenameServerInLcn(lcnPath: string, className: string, oldName: string, newName: string): void {
  let content = readLatin1(lcnPath);

  // 1. Rename in object channels
  content = editObjectsOfClass(content, className, (inner) => {
    const re = new RegExp(`(<Server\\s+Name\\s*=\\s*")${escapeRe(oldName)}(")`, "g");
    return inner.replace(re, `$1${newName}$2`);
  });

  // 2. Rename in Connections: Destination="ObjName.OldName" → "ObjName.NewName"
  // Resolve object->class from the .lcn object list and only rewrite connections whose object is an instance of the edited class.
  const lcnInfo = parseLcn(lcnPath);
  const objMap = new Map<string, string>(); // object name -> class name
  for (const obj of lcnInfo.objects) {
    objMap.set(obj.name, obj.className);
  }

  const connectionRe = new RegExp(`(Destination\\s*=\\s*")([^".]+)\\.(${escapeRe(oldName)})(")`, "g");
  content = content.replace(connectionRe, (match, prefix, objName, serverName, suffix) => {
    const objClass = objMap.get(objName);
    if (objClass === className) {
      return `${prefix}${objName}.${newName}${suffix}`;
    } else if (!objClass) {
      console.warn(
        `Warning: Could not resolve class for object "${objName}" in ${lcnPath} when renaming server "${oldName}" to "${newName}"`,
      );
    }
    return match;
  });

  writeLatin1(lcnPath, content);
}

export function cascadeRenameClientInLcn(
  lcnPath: string,
  className: string,
  oldName: string,
  newName: string,
  objectNames: string[], // objects of this class in this network
): void {
  let content = readLatin1(lcnPath);

  // 1. Rename in object channels
  content = editObjectsOfClass(content, className, (inner) => {
    const re = new RegExp(`(<Client\\s+Name\\s*=\\s*")${escapeRe(oldName)}(")`, "g");
    return inner.replace(re, `$1${newName}$2`);
  });

  // 2. Rename in Connections Source="ObjName.OldClientName"
  for (const objName of objectNames) {
    content = content.replace(
      new RegExp(`(Source\\s*=\\s*")${escapeRe(objName)}\\.${escapeRe(oldName)}(")`, "g"),
      `$1${objName}.${newName}$2`,
    );
  }

  writeLatin1(lcnPath, content);
}

export function cascadeRemoveClientFromLcn(
  lcnPath: string,
  className: string,
  clientName: string,
  objectNames: string[],
): void {
  let content = readLatin1(lcnPath);

  // 1. Remove from object channels
  content = editObjectsOfClass(content, className, (inner) => inner.replace(clientLineRegex(clientName), ""));

  // 2. Remove Connection lines that source from these objects' removed client
  for (const objName of objectNames) {
    content = content.replace(
      new RegExp(
        `[ \\t]*<Connection[^>]*Source\\s*=\\s*"${escapeRe(objName)}\\.${escapeRe(clientName)}"[^\\n]*\\n`,
        "g",
      ),
      "",
    );
  }

  writeLatin1(lcnPath, content);
}

export function cascadeRemoveServerFromLcn(
  lcnPath: string,
  className: string,
  serverName: string,
  objectNames: string[],
): void {
  let content = readLatin1(lcnPath);

  // 1. Remove from object channels
  content = editObjectsOfClass(content, className, (inner) => inner.replace(serverLineRegex(serverName), ""));

  // 2. Remove Connection lines that target these objects' removed server
  for (const objName of objectNames) {
    content = content.replace(
      new RegExp(
        `[ \\t]*<Connection[^>]*Destination\\s*=\\s*"${escapeRe(objName)}\\.${escapeRe(serverName)}"[^\\n]*\\n`,
        "g",
      ),
      "",
    );
  }

  writeLatin1(lcnPath, content);
}

// ─────────────────────────────────────────────────────────────────────────────
// Find objects of a class across all .lcn files
// ─────────────────────────────────────────────────────────────────────────────

export function findObjectsOfClass(lcnPaths: string[], className: string): Map<string, string[]> {
  const result = new Map<string, string[]>(); // lcnPath → object names
  for (const lcnPath of lcnPaths) {
    if (!existsSync(lcnPath)) continue;
    const info = parseLcn(lcnPath);
    const names = info.objects.filter((o) => o.className === className).map((o) => o.name);
    if (names.length > 0) result.set(lcnPath, names);
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// ST body parsing  (sections between *) and end-of-file)
// ─────────────────────────────────────────────────────────────────────────────

export interface StVariable {
  name: string;
  type: string;
}

export interface StMethodParam {
  name: string;
  type: string;
  direction: "input" | "output" | "in_out";
}

export interface StMethodSig {
  name: string;
  modifiers: string[]; // e.g. ["VIRTUAL", "GLOBAL"]
  params: StMethodParam[];
}

export interface StBodyInfo {
  variables: StVariable[];
  methods: StMethodSig[];
}

/** Split a .st file into its major sections. */
function splitStSections(content: string): {
  pre: string; // up to and including *)
  classPart: string; // CLASS...END_CLASS; + pragmas (between *) and //}}LSL_DECLARATION)
  implPart: string; // //}}LSL_DECLARATION onwards (method implementations)
} {
  const xmlEnd = (() => {
    const si = content.indexOf("(*!");
    if (si < 0) return -1;
    let depth = 1;
    let pos = si + 3;
    while (pos < content.length - 1) {
      if (content[pos] === "(" && content[pos + 1] === "*") {
        depth++;
        pos += 2;
      } else if (content[pos] === "*" && content[pos + 1] === ")") {
        depth--;
        if (depth === 0) return pos;
        pos += 2;
      } else {
        pos++;
      }
    }
    return -1;
  })();
  if (xmlEnd < 0) return { pre: content, classPart: "", implPart: "" };

  const afterXml = xmlEnd + 2; // position after *)
  const implIdx = content.indexOf("//}}LSL_DECLARATION", afterXml);
  if (implIdx < 0) {
    return {
      pre: content.slice(0, afterXml),
      classPart: content.slice(afterXml),
      implPart: "",
    };
  }
  return {
    pre: content.slice(0, afterXml),
    classPart: content.slice(afterXml, implIdx),
    implPart: content.slice(implIdx),
  };
}

/** Return the line range for a named section (e.g. "Variables") in the class body. */
function findSectionRange(text: string, sectionMarker: string): { start: number; end: number } | null {
  const markerRe = new RegExp(`\\/\\/\\s*${escapeRe(sectionMarker)}\\s*:`, "i");
  const m = markerRe.exec(text);
  if (!m) return null;

  const start = m.index + m[0].length; // character after the marker line's colon

  // Find the next section marker line (// + word) or END_CLASS;.
  // Use multiline mode with ^[ \t]* so n.index lands at the START of the line,
  // not mid-line at the //, keeping the marker's leading whitespace in slice(range.end).
  const nextSection = new RegExp(`^[ \\t]*(?:\\/\\/[A-Za-z]|END_CLASS\\s*;)`, "gm");
  nextSection.lastIndex = start;
  const n = nextSection.exec(text);
  const end = n ? n.index : text.length;
  return { start, end };
}

// ─────────────────────────────────────────────────────────────────────────────
// ST body channel type declarations  (//Servers: and //Clients: sections)
// These are in sync with the XML block — update both together when adding channels.
// ─────────────────────────────────────────────────────────────────────────────

function editStBody(stPath: string, editFn: (content: string) => string): void {
  writeLatin1(stPath, editFn(readLatin1(stPath)));
}

function insertIntoSection(text: string, sectionMarker: string, newLine: string): string {
  const range = findSectionRange(text, sectionMarker);
  if (!range) return text; // section not found — leave unchanged
  // Insert before the end of the section
  return text.slice(0, range.end) + newLine + text.slice(range.end);
}

function removeLineFromSection(text: string, sectionMarker: string, namePattern: string): string {
  const range = findSectionRange(text, sectionMarker);
  if (!range) return text;
  const section = text.slice(range.start, range.end);
  const re = new RegExp(`[ \\t]*${escapeRe(namePattern)}[ \\t]*:[^\\n]*\\n`, "");
  const newSection = section.replace(re, "");
  return text.slice(0, range.start) + newSection + text.slice(range.end);
}

export function addServerTypeToStBody(stPath: string, name: string, stType: string): void {
  editStBody(stPath, (c) => {
    const eol = c.includes("\r\n") ? "\r\n" : "\n";
    return insertIntoSection(c, "Servers", `\t${name} \t: ${stType};${eol}`);
  });
}

export function removeServerTypeFromStBody(stPath: string, name: string): void {
  editStBody(stPath, (c) => removeLineFromSection(c, "Servers", name));
}

export function renameServerInStBody(stPath: string, oldName: string, newName: string): void {
  editStBody(stPath, (c) => {
    const { pre, classPart, implPart } = splitStSections(c);
    const range = findSectionRange(classPart, "Servers");
    if (!range) return c;
    const before = classPart.slice(0, range.start);
    const section = classPart.slice(range.start, range.end);
    const after = classPart.slice(range.end);
    const newSection = section.replace(new RegExp(`\\b${escapeRe(oldName)}\\b(?=[ \\t]*:)`, "g"), newName);
    const newClassPart = before + newSection + after;
    return pre + newClassPart + implPart;
  });
}

export function addClientTypeToStBody(stPath: string, name: string, stType: string): void {
  editStBody(stPath, (c) => {
    const eol = c.includes("\r\n") ? "\r\n" : "\n";
    return insertIntoSection(c, "Clients", `\t${name} \t: ${stType};${eol}`);
  });
}

export function removeClientTypeFromStBody(stPath: string, name: string): void {
  editStBody(stPath, (c) => removeLineFromSection(c, "Clients", name));
}

export function renameClientInStBody(stPath: string, oldName: string, newName: string): void {
  editStBody(stPath, (c) => {
    const { pre, classPart, implPart } = splitStSections(c);
    const range = findSectionRange(classPart, "Clients");
    if (!range) return c;
    const before = classPart.slice(0, range.start);
    const section = classPart.slice(range.start, range.end);
    const after = classPart.slice(range.end);
    const newSection = section.replace(new RegExp(`\\b${escapeRe(oldName)}\\b(?=[ \\t]*:)`, "g"), newName);
    const newClassPart = before + newSection + after;
    return pre + newClassPart + implPart;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Variables
// ─────────────────────────────────────────────────────────────────────────────

export function addVariableToSt(stPath: string, name: string, type: string): void {
  editStBody(stPath, (c) => {
    const eol = c.includes("\r\n") ? "\r\n" : "\n";
    return insertIntoSection(c, "Variables", `\t\t${name} \t: ${type};${eol}`);
  });
}

export function removeVariableFromSt(stPath: string, name: string): void {
  editStBody(stPath, (c) => removeLineFromSection(c, "Variables", name));
}

/**
 * Rename a variable in the class declaration.
 * If renameInBody is true, also renames whole-word occurrences in the
 * implementation section (use with care — may affect unrelated identifiers).
 * Returns the number of replacements made in the implementation section.
 */
export function renameVariableInSt(stPath: string, oldName: string, newName: string, renameInBody = false): number {
  let bodyReplacements = 0;
  editStBody(stPath, (content) => {
    const { pre, classPart, implPart } = splitStSections(content);

    // 1. Rename in the class declaration (variables section only)
    const varRange = findSectionRange(classPart, "Variables");
    let newClassPart = classPart;
    if (varRange) {
      const section = classPart.slice(varRange.start, varRange.end);
      const newSection = section.replace(new RegExp(`\\b${escapeRe(oldName)}\\b`, "gi"), (m) => {
        const newNameFirstChar = newName[0];
        const oldNameFirstChar = oldName[0];
        const matchFirstChar = m[0];
        return newNameFirstChar && oldNameFirstChar && newNameFirstChar === oldNameFirstChar
          ? newName
          : matchFirstChar && matchFirstChar === matchFirstChar.toUpperCase()
            ? (newName[0] ?? "").toUpperCase() + newName.slice(1)
            : newName;
      });
      newClassPart = classPart.slice(0, varRange.start) + newSection + classPart.slice(varRange.end);
    }

    // 2. Optionally rename in the implementation section
    let newImplPart = implPart;
    if (renameInBody) {
      const re = new RegExp(`\\b${escapeRe(oldName)}\\b`, "gi");
      newImplPart = implPart.replace(re, (m) => {
        bodyReplacements++;
        // Preserve case of first letter
        const newNameFirstChar = newName[0];
        const oldNameFirstChar = oldName[0];
        const matchFirstChar = m[0];
        return newNameFirstChar && oldNameFirstChar && newNameFirstChar === oldNameFirstChar
          ? newName
          : matchFirstChar && matchFirstChar === matchFirstChar.toUpperCase()
            ? (newName[0] ?? "").toUpperCase() + newName.slice(1)
            : newName;
      });
    }

    return pre + newClassPart + newImplPart;
  });
  return bodyReplacements;
}

// ─────────────────────────────────────────────────────────────────────────────
// Methods
// ─────────────────────────────────────────────────────────────────────────────

export interface AddMethodOptions {
  name: string;
  modifiers?: string[]; // e.g. ["VIRTUAL", "GLOBAL"]
  params?: Array<{ name: string; type: string; direction?: "input" | "output" | "in_out" }>;
  body?: string; // implementation body; default is "// TODO: implement"
}

function buildMethodDeclaration(opts: AddMethodOptions, eol = "\n"): string {
  const modStr = opts.modifiers?.length ? opts.modifiers.join(" ") + " " : "";
  const lines: string[] = [`\tFUNCTION ${modStr}${opts.name}`];
  const inputs = (opts.params ?? []).filter((p) => !p.direction || p.direction === "input");
  const outputs = (opts.params ?? []).filter((p) => p.direction === "output");
  const inouts = (opts.params ?? []).filter((p) => p.direction === "in_out");

  if (inputs.length) {
    lines.push("\t\tVAR_INPUT");
    for (const p of inputs) lines.push(`\t\t\t${p.name} \t: ${p.type};`);
    lines.push("\t\tEND_VAR");
  }
  if (outputs.length) {
    lines.push("\t\tVAR_OUTPUT");
    for (const p of outputs) lines.push(`\t\t\t${p.name} \t: ${p.type};`);
    lines.push("\t\tEND_VAR");
  }
  if (inouts.length) {
    lines.push("\t\tVAR_IN_OUT");
    for (const p of inouts) lines.push(`\t\t\t${p.name} \t: ${p.type};`);
    lines.push("\t\tEND_VAR");
  }
  lines.push("\t\t;"); // declaration ends with ;
  return lines.join(eol) + eol;
}

function buildMethodImplementation(className: string, opts: AddMethodOptions, eol = "\n"): string {
  const lines: string[] = [`FUNCTION ${className}::${opts.name}`];
  const inputs = (opts.params ?? []).filter((p) => !p.direction || p.direction === "input");
  const outputs = (opts.params ?? []).filter((p) => p.direction === "output");
  const inouts = (opts.params ?? []).filter((p) => p.direction === "in_out");

  if (inputs.length) {
    lines.push("\tVAR_INPUT");
    for (const p of inputs) lines.push(`\t\t${p.name} \t: ${p.type};`);
    lines.push("\tEND_VAR");
  }
  if (outputs.length) {
    lines.push("\tVAR_OUTPUT");
    for (const p of outputs) lines.push(`\t\t${p.name} \t: ${p.type};`);
    lines.push("\tEND_VAR");
  }
  if (inouts.length) {
    lines.push("\tVAR_IN_OUT");
    for (const p of inouts) lines.push(`\t\t${p.name} \t: ${p.type};`);
    lines.push("\tEND_VAR");
  }
  lines.push("");
  lines.push("\t" + (opts.body ?? `// TODO: implement ${opts.name}`));
  lines.push("");
  lines.push("END_FUNCTION");
  return lines.join(eol) + eol + eol;
}

export function addMethodToSt(stPath: string, className: string, opts: AddMethodOptions): void {
  editStBody(stPath, (content) => {
    const eol = content.includes("\r\n") ? "\r\n" : "\n";
    const { pre, classPart, implPart } = splitStSections(content);

    // 1. Add declaration to //Functions: section (before //Tables: or END_CLASS;)
    const funcRange = findSectionRange(classPart, "Functions");
    let newClassPart = classPart;
    if (funcRange) {
      const decl = buildMethodDeclaration(opts, eol);
      newClassPart = classPart.slice(0, funcRange.end) + decl + classPart.slice(funcRange.end);
    }

    // 2. Add implementation to end of implPart
    const impl = buildMethodImplementation(className, opts, eol);
    const newImplPart = implPart + impl;

    return pre + newClassPart + newImplPart;
  });
}

/** Find a method implementation block: FUNCTION ClassName::Name ... END_FUNCTION */
function findMethodImplRange(
  implPart: string,
  className: string,
  methodName: string,
): { start: number; end: number } | null {
  const headerRe = new RegExp(`FUNCTION\\s+${escapeRe(className)}::${escapeRe(methodName)}\\b`);
  const m = headerRe.exec(implPart);
  if (!m) return null;
  const start = m.index;
  const endRe = /\bEND_FUNCTION\b/g;
  endRe.lastIndex = start;
  const em = endRe.exec(implPart);
  if (!em) return null;
  // include trailing newlines
  let end = em.index + em[0].length;
  while (end < implPart.length && (implPart[end] === "\r" || implPart[end] === "\n")) end++;
  return { start, end };
}

/** Find a method declaration in the Functions section (multi-line, ends with ;) */
function findMethodDeclRange(classPart: string, methodName: string): { start: number; end: number } | null {
  const range = findSectionRange(classPart, "Functions");
  if (!range) return null;
  const section = classPart.slice(range.start, range.end);

  // Match FUNCTION [modifiers] methodName
  const headerRe = new RegExp(`[ \\t]*FUNCTION(?:[\\s\\w]*?)\\s+${escapeRe(methodName)}\\b`);
  const m = headerRe.exec(section);
  if (!m) return null;

  const declStart = range.start + m.index;

  // Scan forward tracking VAR block depth to find the closing ; at depth 0.
  // Params have ; inside VAR_INPUT/VAR_OUTPUT/VAR_IN_OUT blocks (depth > 0).
  // The declaration-closing ; is always at depth 0 (on the FUNCTION line itself
  // for no-param methods, or on a separate line / end of last END_VAR for parameterised ones).
  const tokenRe = /\bVAR(?:_INPUT|_OUTPUT|_IN_OUT)\b|\bEND_VAR\b|;/g;
  tokenRe.lastIndex = range.start + m.index + m[0].length;
  let depth = 0;
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(classPart)) !== null) {
    if (token.index >= range.end) break;
    if (token[0] === "END_VAR") {
      depth--;
    } else if (token[0] !== ";") {
      depth++; // VAR_INPUT, VAR_OUTPUT, or VAR_IN_OUT
    } else if (depth === 0) {
      let declEnd = token.index + 1;
      while (declEnd < classPart.length && (classPart[declEnd] === "\r" || classPart[declEnd] === "\n")) declEnd++;
      return { start: declStart, end: declEnd };
    }
  }
  return null;
}

export function removeMethodFromSt(stPath: string, className: string, name: string): void {
  editStBody(stPath, (content) => {
    const { pre, classPart, implPart } = splitStSections(content);

    // Remove declaration
    const declRange = findMethodDeclRange(classPart, name);
    let newClassPart = classPart;
    if (declRange) {
      newClassPart = classPart.slice(0, declRange.start) + classPart.slice(declRange.end);
    }

    // Remove implementation
    const implRange = findMethodImplRange(implPart, className, name);
    let newImplPart = implPart;
    if (implRange) {
      newImplPart = implPart.slice(0, implRange.start) + implPart.slice(implRange.end);
    }

    return pre + newClassPart + newImplPart;
  });
}

export function renameMethodInSt(stPath: string, className: string, oldName: string, newName: string): void {
  editStBody(stPath, (content) => {
    const { pre, classPart, implPart } = splitStSections(content);

    // 1. Rename in the Functions section declaration header
    const funcRange = findSectionRange(classPart, "Functions");
    let newClassPart = classPart;
    if (funcRange) {
      const section = classPart.slice(funcRange.start, funcRange.end);
      const newSection = section.replace(
        new RegExp(`(FUNCTION(?:[\\s\\w]*)\\s+)${escapeRe(oldName)}\\b`, "g"),
        `$1${newName}`,
      );
      newClassPart = classPart.slice(0, funcRange.start) + newSection + classPart.slice(funcRange.end);
    }

    // 2. Rename implementation header: FUNCTION ClassName::OldName
    const newImplPart = implPart.replace(
      new RegExp(`(FUNCTION\\s+${escapeRe(className)}::)${escapeRe(oldName)}\\b`, "g"),
      `$1${newName}`,
    );

    return pre + newClassPart + newImplPart;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// .st method inspection
// ─────────────────────────────────────────────────────────────────────────────

export interface StMethodInfo {
  name: string;
  qualifiedName: string;
  signature: string;
  startLine: number;
  endLine: number;
  lineCount: number;
  isGenerated: boolean;
  isImplementation: boolean;
}

const ST_METHOD_QUALIFIERS = new Set(["VIRTUAL", "GLOBAL", "LOCAL", "TAB", "A_", "C_", "S_"]);

function parseFunctionHeaderName(headerLine: string): { name: string; qualifiedName: string } | null {
  const withoutComment = headerLine.replace(/\/\/.*$/, "").trim();
  const m = /^FUNCTION\b(.*)$/i.exec(withoutComment);
  if (!m) return null;
  const rest = (m[1] ?? "").trim();
  if (!rest) return null;

  const tokens = rest
    .split(/\s+/)
    .map((t) => t.replace(/[;(].*$/, "").trim())
    .filter(Boolean);
  const qualified = tokens.find((t) => t.includes("::"));
  if (qualified) {
    const idx = qualified.indexOf("::");
    const name = qualified.slice(idx + 2) || qualified;
    return { name, qualifiedName: qualified };
  }

  for (const tok of tokens) {
    if (!ST_METHOD_QUALIFIERS.has(tok.toUpperCase())) {
      return { name: tok, qualifiedName: tok };
    }
  }
  return null;
}

/**
 * Parse method implementations (`FUNCTION ... END_FUNCTION`) from a `.st` source string.
 * Prototypes inside `CLASS ... END_CLASS;` are ignored when `END_CLASS;` is present.
 */
export function parseStMethods(source: string): StMethodInfo[] {
  const lines = source.split(/\r?\n/);
  let endClassLine = -1;
  let implLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (endClassLine < 0 && /^END_CLASS\b/i.test(trimmed)) {
      endClassLine = i;
    }
    if (implLine < 0 && trimmed.startsWith("//{{LSL_IMPLEMENTATION")) {
      implLine = i;
    }
  }

  const scanStart = endClassLine >= 0 ? endClassLine + 1 : 0;
  const methods: StMethodInfo[] = [];

  for (let i = scanStart; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!/^FUNCTION\b/i.test(trimmed)) continue;
    // Skip single-line prototypes if scanning a file without END_CLASS;
    if (/;\s*(?:\/\/.*)?$/.test(trimmed)) continue;

    const parsed = parseFunctionHeaderName(trimmed);
    if (!parsed) continue;

    let endIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*END_FUNCTION\b/i.test(lines[j]!)) {
        endIdx = j;
        break;
      }
    }
    if (endIdx < 0) continue;

    const isGenerated = parsed.name === "@CT_" || parsed.name === "@STD" || (implLine >= 0 && i < implLine);
    const isImplementation = implLine >= 0 ? i > implLine : !isGenerated;

    methods.push({
      name: parsed.name,
      qualifiedName: parsed.qualifiedName,
      signature: trimmed,
      startLine: i + 1,
      endLine: endIdx + 1,
      lineCount: endIdx - i + 1,
      isGenerated,
      isImplementation,
    });

    i = endIdx;
  }

  return methods;
}

/**
 * Extract a single method block (`FUNCTION ... END_FUNCTION`) by bare name or `Class::Method`.
 */
export function extractStMethod(source: string, methodName: string): { method: StMethodInfo; source: string } | null {
  const methods = parseStMethods(source);
  const needle = methodName.trim();
  const needleLower = needle.toLowerCase();

  const method =
    methods.find((m) => m.name === needle || m.qualifiedName === needle) ??
    methods.find((m) => m.name.toLowerCase() === needleLower || m.qualifiedName.toLowerCase() === needleLower);

  if (!method) return null;

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  return {
    method,
    source: lines.slice(method.startLine - 1, method.endLine).join(eol),
  };
}
