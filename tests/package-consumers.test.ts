import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { temporaryDirectory } from "./support/process.js";

const nodeRequire = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, import.meta.url.endsWith(".js") ? "../.." : "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  types: string;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

test("installed-name consumers compile and the built public entries stay separate", (t) => {
  const directory = temporaryDirectory(t, "keiyaku-consumer-");
  const modules = join(directory, "node_modules");
  const installed = join(modules, "@astrosheep/keiyaku");
  linkDirectory(root, installed);
  writeFileSync(join(directory, "package.json"), '{"type":"module"}\n');
  for (const name of ["@types/node", "undici-types"]) {
    linkDirectory(dirname(nodeRequire.resolve(`${name}/package.json`)), join(modules, name));
  }
  const localModules = dirname(dirname(nodeRequire.resolve("zod/package.json")));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    linkDirectory(join(localModules, name), join(modules, name));
  }
  const fixtures = join(root, "tests/fixtures/consumers");
  const inputs = readdirSync(fixtures).filter((name) => name.endsWith(".ts")).map((name) => {
    copyFileSync(join(fixtures, name), join(directory, name));
    return join(directory, name);
  });
  const program = ts.createProgram(inputs, {
    noEmit: true, strict: true, exactOptionalPropertyTypes: true, skipLibCheck: true, preserveSymlinks: true,
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, typeRoots: [join(modules, "@types")], types: ["node"],
  });
  assert.equal(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
    getCanonicalFileName: (file) => file, getCurrentDirectory: () => directory, getNewLine: () => "\n",
  }), "");
  const entry = program.getSourceFile(join(installed, manifest.types));
  assert.ok(entry, "the compiled consumer must resolve the installed declaration entry");
  for (const file of [entry, ts.createSourceFile("index.ts", readFileSync(join(root, "src/index.ts"), "utf8"), ts.ScriptTarget.Latest)]) {
    assert.ok(!file.statements.some((statement) => ts.isExportDeclaration(statement) &&
      (statement.exportClause === undefined || ts.isNamespaceExport(statement.exportClause))), "root exports must be named");
  }
  assertDeclarationClosure(program, entry);

  execFileSync("git", ["init", "--quiet", directory]);
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import * as root from "@astrosheep/keiyaku";
    import * as pi from "@astrosheep/keiyaku/pi";
    assert.deepEqual(Object.keys(pi).sort(), ["registerKeiyakuExtension", "registerKeiyakuTools"]);
    for (const name of Object.keys(pi)) assert.ok(!(name in root));
    assert.throws(() => Reflect.construct(root.Kei, []), TypeError);
    const repo = await root.Repo.at(process.cwd());
    const wait = await root.Keis.of(repo).wait({ contracts: ["kei/missing"], timeoutMs: 0 });
    assert.equal(wait.kind, "contract");
    assert.equal(wait.reason, "missing");
    assert.ok(root.Akumas.of(process.cwd()).akuma("aku/worker/00000001") instanceof root.Akuma);
    await assert.rejects(import("@astrosheep/keiyaku/build/src/core/facts/types.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  `], { cwd: directory, stdio: "pipe" });
});

function linkDirectory(source: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(source, path, process.platform === "win32" ? "junction" : "dir");
}

test("core installation does not require the separately installed Paseo or Square observers", () => {
  const locked = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages[""];
  for (const entry of [manifest, locked]) {
    for (const name of ["@astrosheep/keiyaku-plugin-square", "@astrosheep/keiyaku-plugin-paseo", "@getpaseo/server"]) {
      assert.equal(entry.dependencies[name], undefined);
      assert.equal(entry.optionalDependencies?.[name], undefined);
    }
  }
});

const privateCapabilityNames = new Set([
  "recordAction",
  "recordActions",
  "attemptAttributionWrite",
  "nukeAttribution",
  "attributionDbPath",
  "z",
  "DebtUpdateInvocation",
  "debtRowViewLimit",
  "KEIYAKU_HANDLE",
  "RepositoryScope",
  "LocalContractCompositionCapture",
  "NukeGitOptions",
  "nukeWithGit",
  "ScopedAkumaHost",
  "BodyLauncher",
  "createKeiHandle",
  "failureReceipt",
  "classifyVerb",
  "KanshiInput",
]);
type ClassSide = "instance" | "static" | "value";

// Follow local declarations by symbol identity and reachable signature/class side.
function assertDeclarationClosure(program: ts.Program, entry: ts.SourceFile): void {
  const checker = program.getTypeChecker();
  const unalias = (symbol: ts.Symbol): ts.Symbol =>
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(entry)!);
  const publicSymbols = new Set(exported.map(unalias));
  const publicValues = new Set(
    exported
      .filter(
        (symbol) =>
          Boolean(unalias(symbol).flags & ts.SymbolFlags.Value) &&
          !symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration),
      )
      .map(unalias),
  );
  const publicByName = new Map([...publicSymbols].map((symbol) => [symbol.name, symbol]));
  const localRoot = resolve(dirname(entry.fileName)).replaceAll("\\", "/") + "/";
  const local = (symbol: ts.Symbol): boolean =>
    (symbol.declarations ?? []).some((declaration) =>
      resolve(declaration.getSourceFile().fileName).replaceAll("\\", "/").startsWith(localRoot),
    );
  assert.ok([...publicSymbols].some(local), "the declaration walk must reach local public owners");
  assert.deepEqual(
    exported
      .filter((symbol) => symbol.name.endsWith("Schema") || privateCapabilityNames.has(symbol.name))
      .map((symbol) => symbol.name),
    [],
  );
  const backingClasses = new Set<ts.Symbol>();
  [...publicSymbols].forEach((symbol) =>
    (symbol.declarations ?? []).forEach((declaration) => {
      const backing =
        ts.isTypeAliasDeclaration(declaration) && ts.isTypeReferenceNode(declaration.type)
          ? checker.getSymbolAtLocation(declaration.type.typeName)
          : undefined;
      if (backing !== undefined) backingClasses.add(unalias(backing));
    }),
  );
  const hidden = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword,
    );
  const transparent = (symbol: ts.Symbol, reference: ts.Node): boolean => {
    const owner = ts.findAncestor(
      reference,
      (node) =>
        ts.isFunctionLike(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isVariableDeclaration(node),
    );
    return (
      !(owner !== undefined && ts.isFunctionLike(owner)) &&
      (symbol.declarations ?? []).some((declaration) => {
        if (!ts.isTypeAliasDeclaration(declaration)) return false;
        const type = checker.getTypeAtLocation(declaration);
        return type.getCallSignatures().length === 0 && type.getConstructSignatures().length === 0;
      })
    );
  };
  const visited = new Map<ts.Symbol, Set<string>>();
  const failures = new Set<string>();
  const visitSymbol = (symbol: ts.Symbol, callable = false, side: ClassSide = "instance"): void => {
    symbol = unalias(symbol);
    if (!local(symbol)) return;
    const context = `${callable}:${side}`;
    const contexts = visited.get(symbol) ?? new Set<string>();
    if (contexts.has(context)) return;
    contexts.add(context);
    visited.set(symbol, contexts);
    for (const declaration of symbol.declarations ?? []) visit(declaration, callable, side);
  };
  const visit = (node: ts.Node, callable = false, side: ClassSide = "instance"): void => {
    if (hidden(node) || ts.isTypeParameterDeclaration(node)) return;
    if (ts.isTypeQueryNode(node)) {
      const found = checker.getSymbolAtLocation(node.exprName);
      if (found !== undefined) {
        const symbol = unalias(found);
        if (privateCapabilityNames.has(symbol.name))
          failures.add(`Private capability reachable: ${node.getSourceFile().fileName}: ${symbol.name}`);
        visitSymbol(symbol, callable, "value");
      }
      for (const argument of node.typeArguments ?? []) visit(argument, callable);
      return;
    }
    if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node) || ts.isImportTypeNode(node)) {
      const name = ts.isTypeReferenceNode(node)
        ? node.typeName
        : ts.isExpressionWithTypeArguments(node)
          ? node.expression
          : node.qualifier;
      const found = name === undefined ? undefined : checker.getSymbolAtLocation(name);
      if (found !== undefined) {
        const symbol = unalias(found);
        if (!(symbol.flags & ts.SymbolFlags.TypeParameter) && local(symbol)) {
          const location = `${node.getSourceFile().fileName}: ${symbol.name}`;
          if (privateCapabilityNames.has(symbol.name)) failures.add(`Private capability reachable: ${location}`);
          const canonicalPublic = publicByName.get(symbol.name);
          if (canonicalPublic !== undefined && canonicalPublic !== symbol)
            failures.add(`Distinct public symbol: ${location}`);
          if (
            callable &&
            !ts.isExpressionWithTypeArguments(node) &&
            !publicSymbols.has(symbol) &&
            !backingClasses.has(symbol) &&
            !transparent(symbol, node)
          )
            failures.add(`Unexported callable type: ${location}`);
          visitSymbol(
            symbol,
            callable,
            ts.isImportTypeNode(node) && node.isTypeOf
              ? "value"
              : ts.isExpressionWithTypeArguments(node)
                ? side
                : "instance",
          );
        }
      }
      for (const argument of node.typeArguments ?? []) visit(argument, callable);
      return;
    }
    if (ts.isClassDeclaration(node)) {
      const heritageSide = side === "value" && node.members.some(ts.isConstructorDeclaration) ? "static" : side;
      for (const heritage of node.heritageClauses ?? []) visit(heritage, callable, heritageSide);
      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member) && side !== "value") continue;
        if (
          side === "instance" &&
          ts.canHaveModifiers(member) &&
          ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        )
          continue;
        visit(member, true, side);
      }
      return;
    }
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isMethodSignature(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isCallSignatureDeclaration(node) ||
      ts.isConstructSignatureDeclaration(node) ||
      ts.isFunctionTypeNode(node)
    ) {
      for (const parameter of node.parameters) if (parameter.type !== undefined) visit(parameter.type, true);
      if (node.type !== undefined) visit(node.type, true);
      return;
    }
    if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
      if (node.type !== undefined) visit(node.type, true);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, callable, side));
  };
  for (const symbol of publicSymbols) visitSymbol(symbol, false, publicValues.has(symbol) ? "value" : "instance");
  assert.deepEqual([...failures].sort(), []);
}
