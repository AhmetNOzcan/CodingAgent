import { describe, expect, it } from "vitest";
import { readWorkspaceMembers, refusedDependencyChange, topLevelValue, workspacePaths } from "../src/policy/dependencies.js";

const members = new Map<string, string | undefined>([
  ["feature_home_presentation", "0.0.1"],
  ["composites_presentation", "0.0.1"],
  ["core_ui", "0.0.1"],
  ["unversioned", undefined],
]);

// The shape of a TradeHub workspace member.
const before = `name: feature_home_presentation
description: Home feature - presentation layer.
version: 0.0.1
publish_to: none

environment:
  sdk: ^3.11.0

resolution: workspace

dependencies:
  flutter:
    sdk: flutter
  core_ui: 0.0.1
  # DeepLinkHandler
  deep_link_domain: 0.0.1
  flutter_bloc: any

dev_dependencies:
  flutter_test:
    sdk: flutter
  mocktail: any

flutter:
  assets:
    - assets/json/
`;

const insertAfter = (anchor: string, line: string): string => before.replace(anchor, `${anchor}\n${line}`);
const check = (after: string): string | null => refusedDependencyChange(before, after, members);

describe("workspace dependency additions", () => {
  it.each([
    ["under dependencies", insertAfter("  core_ui: 0.0.1", "  composites_presentation: 0.0.1")],
    ["as any", insertAfter("  core_ui: 0.0.1", "  composites_presentation: any")],
    ["with a comment and a blank line", insertAfter("  flutter_bloc: any", "\n  # AppDialog\n  composites_presentation: 0.0.1 # shared dialog")],
    ["under dev_dependencies", insertAfter("  mocktail: any", "  composites_presentation: 0.0.1")],
    ["right after a nested entry", before.replace("    sdk: flutter\n  core_ui", "    sdk: flutter\n  composites_presentation: 0.0.1\n  core_ui")],
    ["a member without a version, as any", insertAfter("  core_ui: 0.0.1", "  unversioned: any")],
    ["quoted", insertAfter("  core_ui: 0.0.1", '  composites_presentation: "0.0.1"')],
    ["nothing at all", before],
  ])("accepts a workspace package added %s", (_name, after) => {
    expect(check(after)).toBeNull();
  });

  it.each([
    ["an external package", insertAfter("  core_ui: 0.0.1", "  http: any"), /http is not a package of this workspace/],
    ["a different version", insertAfter("  core_ui: 0.0.1", "  composites_presentation: ^1.0.0"), /must be added as `composites_presentation: 0.0.1`/],
    ["a path dependency", insertAfter("  core_ui: 0.0.1", "  composites_presentation:\n    path: ../../evil"), /not a plain/],
    ["a git dependency in flow style", insertAfter("  core_ui: 0.0.1", "  composites_presentation: {git: https://example.com/x.git}"), /must be added as|not a plain/],
    ["a hosted override nested under an added key", insertAfter("  core_ui: 0.0.1", "  composites_presentation: 0.0.1\n    hosted: https://example.com"), /not a plain/],
    ["a changed version of an existing entry", before.replace("flutter_bloc: any", "flutter_bloc: ^9.0.0"), /existing lines were changed or removed/],
    ["a removed entry", before.replace("  flutter_bloc: any\n", ""), /existing lines were changed or removed/],
    ["a changed resolution mode", before.replace("resolution: workspace", "resolution: null"), /existing lines were changed or removed/],
    ["a dependency_overrides section", before + "\ndependency_overrides:\n  core_ui: 0.0.1\n", /not a plain|outside dependencies/],
    ["an entry in another section", insertAfter("environment:", "  core_ui: 0.0.1"), /outside dependencies and dev_dependencies/],
    ["a new top-level key", before + "executables:\n", /not a plain/],
    ["a deeper-indented line under an existing entry", insertAfter("  core_ui: 0.0.1", "    composites_presentation: 0.0.1"), /not a plain/],
    ["the package itself", insertAfter("  core_ui: 0.0.1", "  feature_home_presentation: 0.0.1"), /cannot depend on itself/],
    ["a package that is already a dependency", insertAfter("  flutter_bloc: any", "  core_ui: any"), /already a dependency/],
    ["a version for a member without one", insertAfter("  core_ui: 0.0.1", "  unversioned: 1.0.0"), /must be added as `unversioned: any`/],
    ["a tab-indented line", insertAfter("  core_ui: 0.0.1", "\tcomposites_presentation: 0.0.1"), /not a plain/],
    ["a multi-document marker", before + "---\nname: other\n", /not a plain/],
  ])("refuses %s", (_name, after, reason) => {
    expect(check(after)).toMatch(reason);
  });

  it("treats Windows line endings like any others", () => {
    const crlf = before.replace(/\n/g, "\r\n");
    expect(refusedDependencyChange(crlf, crlf.replace("  core_ui: 0.0.1\r\n", "  core_ui: 0.0.1\r\n  composites_presentation: 0.0.1\r\n"), members)).toBeNull();
  });
});

describe("workspace members", () => {
  const root = `name: trade_hub
environment:
  sdk: ^3.11.0

workspace:
  - apps/trader_plus
  # core
  - packages/core/ui   # shared widgets
  - 'packages/missing'
  - packages/unnamed

dependency_overrides:
  - not/a/member
`;

  it("reads the member paths of the root manifest", () => {
    expect(workspacePaths(root)).toEqual(["apps/trader_plus", "packages/core/ui", "packages/missing", "packages/unnamed"]);
    expect(workspacePaths("name: plain\n")).toEqual([]);
  });

  it("reads each member's name and version, skipping what it cannot read", async () => {
    const files: Record<string, string> = {
      "pubspec.yaml": root,
      "apps/trader_plus/pubspec.yaml": "name: trader_plus\nversion: 1.2.3+4 # build\n",
      "packages/core/ui/pubspec.yaml": "name: 'core_ui'\nresolution: workspace\n",
      "packages/unnamed/pubspec.yaml": "version: 1.0.0\n",
    };
    const result = await readWorkspaceMembers(async (path) => files[path] ?? null);
    expect([...result]).toEqual([
      ["trader_plus", "1.2.3+4"],
      ["core_ui", undefined],
    ]);
    expect((await readWorkspaceMembers(async () => null)).size).toBe(0);
  });

  it("reads only top-level keys", () => {
    expect(topLevelValue("environment:\n  name: nested\nname: real\n", "name")).toBe("real");
  });
});
