import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { createPilotRegistry } from "../src/core/actions/pilotCatalog.js";
import { checkProjectInvariantsHandler } from "../src/tools/checkProjectInvariants.js";
import { inspectProjectHandler } from "../src/tools/inspectProject.js";
import { classSourceHandler } from "../src/tools/readClassSource.js";
import { extractStMethod, parseStMethods } from "../src/utils/lasalXml.js";

const FIXTURES = join(dirname(import.meta.filename), "fixtures");
const WORK = join(dirname(import.meta.filename), "_work_patch");

function parseToolJson(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
}

const MULTI_METHOD_ST = [
  "(*!",
  '<Class Name="Multi" Revision="1" GUID="{12345678-1234-1234-1234-1234567890AB}" CyclicTask="false" RealtimeTask="false" BackgroundTask="true">',
  "  <Channels>",
  '    <Server Name="ClassSvr" GUID="{12345678-1234-1234-1234-1234567890AC}" Visualized="false" Initialize="false" WriteProtected="true" Retentive="false"/>',
  "  </Channels>",
  "</Class>",
  "*)",
  "Multi : CLASS",
  "  //Servers:",
  "	ClassSvr : SvrChCmd_DINT;",
  "  //Functions:",
  "	FUNCTION VIRTUAL GLOBAL Init;",
  "	FUNCTION VIRTUAL GLOBAL Background",
  "		VAR_INPUT",
  "			EAX : UDINT;",
  "		END_VAR",
  "		VAR_OUTPUT",
  "			state (EAX) : UDINT;",
  "		END_VAR;",
  "  //Tables:",
  "	FUNCTION GLOBAL TAB @CT_;",
  "END_CLASS;",
  "//}}LSL_DECLARATION",
  "",
  "FUNCTION GLOBAL TAB Multi::@CT_",
  '0$UINT, 0$UINT, 0$UINT, TO_UDINT(1253693954), "Multi",',
  "END_FUNCTION",
  "",
  "//{{LSL_IMPLEMENTATION",
  "FUNCTION VIRTUAL GLOBAL Multi::Init",
  "  ClassSvr := 0;",
  "END_FUNCTION",
  "",
  "FUNCTION VIRTUAL GLOBAL Multi::Background",
  "	VAR_INPUT",
  "		EAX : UDINT;",
  "	END_VAR",
  "	VAR_OUTPUT",
  "		state (EAX) : UDINT;",
  "	END_VAR",
  "	state := READY;",
  "	ClassSvr += 1;",
  "END_FUNCTION",
  "",
].join("\r\n");

function setupWorkProject(): string {
  const projDir = join(WORK, "proj");
  mkdirSync(join(projDir, "Class", "Multi"), { recursive: true });
  mkdirSync(join(projDir, "Network"), { recursive: true });
  cpSync(join(FIXTURES, "Motor.st"), join(projDir, "Class", "Motor.st"));
  cpSync(join(FIXTURES, "Sensor.st"), join(projDir, "Class", "Sensor.st"));
  cpSync(join(FIXTURES, "Main.lcn"), join(projDir, "Network", "Main.lcn"));
  writeFileSync(join(projDir, "Class", "Multi", "Multi.st"), MULTI_METHOD_ST, "latin1");
  writeFileSync(join(projDir, "Class", "Multi", "Multi.h"), "// header\r\n", "latin1");

  const lcp = [
    '<?xml version="1.0" encoding="ISO-8859-1" ?>',
    '<Project Name="PatchSample">',
    '  <Options><Directories Class=".\\Class\\" Network=".\\Network\\"/></Options>',
    "  <ClassFiles>",
    '    <File Path=".\\Class\\Motor.st"/>',
    '    <File Path=".\\Class\\Sensor.st"/>',
    '    <File Path=".\\Class\\Multi\\Multi.st"/>',
    "  </ClassFiles>",
    "  <NetworkFiles>",
    '    <File Path=".\\Network\\Main.lcn"/>',
    "  </NetworkFiles>",
    "</Project>",
    "",
  ].join("\r\n");
  const lcpPath = join(projDir, "PatchSample.lcp");
  writeFileSync(lcpPath, lcp, "latin1");
  return lcpPath;
}

beforeEach(() => {
  mkdirSync(WORK, { recursive: true });
});

afterEach(() => {
  rmSync(WORK, { recursive: true, force: true });
});

describe("parseStMethods and extractStMethod", () => {
  it("parses Motor.st fixture without matching class prototype", () => {
    const motorSrc = readFileSync(join(FIXTURES, "Motor.st"), "latin1");
    const methods = parseStMethods(motorSrc);
    expect(methods).toHaveLength(1);
    expect(methods[0]?.name).toBe("Run");
    expect(methods[0]?.qualifiedName).toBe("Motor::Run");
    expect(methods[0]?.isImplementation).toBe(true);
    expect(methods[0]?.isGenerated).toBe(false);
  });

  it("distinguishes generated @CT_ from implementation methods and extracts by bare or qualified name", () => {
    const methods = parseStMethods(MULTI_METHOD_ST);
    expect(methods.map((m) => m.name)).toEqual(["@CT_", "Init", "Background"]);
    expect(methods[0]?.isGenerated).toBe(true);
    expect(methods[0]?.isImplementation).toBe(false);
    expect(methods[1]?.isImplementation).toBe(true);
    expect(methods[2]?.isImplementation).toBe(true);

    const extracted = extractStMethod(MULTI_METHOD_ST, "background");
    expect(extracted).not.toBeNull();
    expect(extracted?.method.qualifiedName).toBe("Multi::Background");
    expect(extracted?.source).toContain("ClassSvr += 1;");
    expect(extracted?.source).toContain("\r\n");
  });
});

describe("readClassSource method inspection and patch", () => {
  it("lists methods, reads one method, and patches atomically preserving CRLF and $ tokens", async () => {
    const lcpPath = setupWorkProject();

    const listRes = parseToolJson(
      await classSourceHandler({ action: "list_methods", class_name: "Multi", lcp_path: lcpPath }),
    );
    expect(listRes.ok).toBe(true);
    const methods = listRes.methods as Array<{ name: string }>;
    expect(methods.map((m) => m.name)).toEqual(["@CT_", "Init", "Background"]);

    const readRes = parseToolJson(
      await classSourceHandler({
        action: "read_method",
        class_name: "Multi",
        method_name: "Background",
        lcp_path: lcpPath,
      }),
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.source).toContain("ClassSvr += 1;");
    const stamp = readRes.stamp as { mtimeMs: number; size: number };

    const patchRes = parseToolJson(
      await classSourceHandler({
        action: "patch",
        class_name: "Multi",
        lcp_path: lcpPath,
        expected_stamp: stamp,
        edits: [
          {
            // Intentionally send LF-only snippets with literal $& to test CRLF normalization & $ safety
            old_text: "\tstate := READY;\n\tClassSvr += 1;",
            new_text: "\tstate := READY;\n\tClassSvr += 2; // $& literal",
          },
        ],
      }),
    );
    expect(patchRes.ok).toBe(true);
    expect(patchRes.editsApplied).toBe(1);

    const updated = readFileSync(join(dirname(lcpPath), "Class", "Multi", "Multi.st"), "latin1");
    expect(updated).toContain("\tClassSvr += 2; // $& literal\r\n");
    expect(updated).not.toMatch(/[^\r]\n/);
  });

  it("rejects stale stamp, ambiguous match without replace_all, and non-latin1 text without modifying file", async () => {
    const lcpPath = setupWorkProject();
    const stPath = join(dirname(lcpPath), "Class", "Multi", "Multi.st");
    const original = readFileSync(stPath, "latin1");

    const stale = parseToolJson(
      await classSourceHandler({
        action: "patch",
        class_name: "Multi",
        lcp_path: lcpPath,
        expected_stamp: { mtimeMs: 1, size: 1 },
        edits: [{ old_text: "ClassSvr := 0;", new_text: "ClassSvr := 1;" }],
      }),
    );
    expect(stale.ok).toBe(false);

    const ambig = parseToolJson(
      await classSourceHandler({
        action: "patch",
        class_name: "Multi",
        lcp_path: lcpPath,
        edits: [{ old_text: "END_FUNCTION", new_text: "END_FUNCTION" }],
      }),
    );
    expect(ambig.ok).toBe(false);
    expect(ambig.error).toContain("matched 3 times");

    const nonLatin1 = parseToolJson(
      await classSourceHandler({
        action: "patch",
        class_name: "Multi",
        lcp_path: lcpPath,
        edits: [{ old_text: "ClassSvr := 0;", new_text: "ClassSvr := 0; // bad — dash" }],
      }),
    );
    expect(nonLatin1.ok).toBe(false);
    expect(nonLatin1.error).toContain("non-latin1");
    expect(readFileSync(stPath, "latin1")).toBe(original);
  });

  it("supports patching .h files with target: 'h'", async () => {
    const lcpPath = setupWorkProject();
    const res = parseToolJson(
      await classSourceHandler({
        action: "patch",
        class_name: "Multi",
        target: "h",
        lcp_path: lcpPath,
        edits: [{ old_text: "// header", new_text: "// updated header" }],
      }),
    );
    expect(res.ok).toBe(true);
    const h = readFileSync(join(dirname(lcpPath), "Class", "Multi", "Multi.h"), "latin1");
    expect(h).toBe("// updated header\r\n");
  });
});

describe("inspectProject scoped filters", () => {
  it("filters by class_prefix and network_names", async () => {
    const lcpPath = setupWorkProject();
    const res = parseToolJson(
      await inspectProjectHandler({
        lcp_path: lcpPath,
        class_prefix: ["mu"],
        network_names: ["main"],
      }),
    );
    expect(res.totalClasses).toBe(3);
    expect(res.matchedClasses).toBe(1);
    const summary = res.classSummary as Array<{ name: string }>;
    expect(summary.map((c) => c.name)).toEqual(["Multi"]);
    expect(res.matchedNetworks).toBe(1);
    const nets = res.networks as Array<{ name: string }>;
    expect(nets.map((n) => n.name)).toEqual(["Main"]);
  });
});

describe("checkProjectInvariantsHandler", () => {
  it("detects non-C_ C++ files, UTF-8 BOM, and bare LF line endings", async () => {
    const lcpPath = setupWorkProject();
    const projDir = dirname(lcpPath);

    // Clean check first (disable guid check for minimal fixture lacking @CT_ on Motor/Sensor)
    const clean = parseToolJson(await checkProjectInvariantsHandler({ lcp_path: lcpPath, check_guids: false }));
    expect(clean.ok).toBe(true);
    expect(clean.errorCount).toBe(0);

    // Add a non-C_ .cpp and a UTF-8 BOM + LF .st file
    const badCppPath = join(projDir, "Class", "Multi", "Multi.cpp");
    writeFileSync(badCppPath, 'extern "C" int foo() { return 0; }\r\n', "latin1");
    const lcpUpdated = readFileSync(lcpPath, "latin1").replace(
      '<File Path=".\\Class\\Multi\\Multi.st"/>',
      '<File Path=".\\Class\\Multi\\Multi.st"/>\r\n    <File Path=".\\Class\\Multi\\Multi.cpp"/>',
    );
    writeFileSync(lcpPath, lcpUpdated, "latin1");

    const stPath = join(projDir, "Class", "Multi", "Multi.st");
    const bomBuf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("Multi : CLASS\nEND_CLASS;\n", "latin1"),
    ]);
    writeFileSync(stPath, bomBuf);

    const dirty = parseToolJson(await checkProjectInvariantsHandler({ lcp_path: lcpPath, check_guids: false }));
    expect(dirty.ok).toBe(false);
    const issues = dirty.issues as Array<{ rule: string; severity: string }>;
    expect(issues.some((i) => i.rule === "cpp_prefix" && i.severity === "error")).toBe(true);
    expect(issues.some((i) => i.rule === "utf8_bom" && i.severity === "error")).toBe(true);
    expect(issues.some((i) => i.rule === "line_endings_lf" && i.severity === "warning")).toBe(true);
  });

  it("registers the new class2 actions in the pilot catalog", () => {
    const registry = createPilotRegistry();
    for (const id of [
      "class2.class.list_methods",
      "class2.class.read_method",
      "class2.class.patch_source",
      "class2.project.check_invariants",
    ]) {
      expect(registry.get(id), id).toBeDefined();
    }
  });
});
