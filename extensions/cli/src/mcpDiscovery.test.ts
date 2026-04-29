import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

let tmpDir: string;
let homeDir: string;
let originalCwd: string;
let projectDir: string;

vi.mock("./env.js", () => ({
  env: {
    get continueHome() {
      return homeDir;
    },
  },
}));

let discoverLocalMcpServers: typeof import("./mcpDiscovery.js").discoverLocalMcpServers;

beforeEach(async () => {
  originalCwd = process.cwd();

  tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mcp-discovery-")),
  );
  projectDir = path.join(tmpDir, "project");
  homeDir = path.join(tmpDir, "home");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  process.chdir(projectDir);

  ({ discoverLocalMcpServers } = await import("./mcpDiscovery.js"));
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeProject(file: string, content: string): string {
  const dir = path.join(projectDir, ".continue", "mcpServers");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, file);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function writeGlobal(file: string, content: string): string {
  const dir = path.join(homeDir, "mcpServers");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, file);
  fs.writeFileSync(filePath, content);
  return filePath;
}

test("discoverLocalMcpServers returns empty when no mcpServers directories exist", () => {
  const result = discoverLocalMcpServers();
  expect(result.servers).toEqual([]);
  expect(result.warnings).toEqual([]);
});

test("discoverLocalMcpServers loads a YAML standalone block from project dir", () => {
  const filePath = writeProject(
    "playwright.yaml",
    `name: Playwright block
version: 0.0.1
schema: v1
mcpServers:
  - name: Browser search
    command: npx
    args:
      - "@playwright/mcp@latest"
`,
  );

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers).toHaveLength(1);
  expect(result.servers[0].name).toBe("Browser search");
  expect(result.servers[0]).toMatchObject({ command: "npx" });
  expect(result.servers[0].sourceFile).toBe(filePath);
});

test("discoverLocalMcpServers parses a Claude Desktop-style JSON file", () => {
  writeProject(
    "claude-desktop.json",
    JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
        },
        api: {
          type: "http",
          url: "https://example.test/mcp",
          headers: { "X-Test": "1" },
        },
      },
    }),
  );

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers.map((s) => s.name).sort()).toEqual(["api", "github"]);
  const github = result.servers.find((s) => s.name === "github") as any;
  expect(github.type).toBe("stdio");
  expect(github.env.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
  const api = result.servers.find((s) => s.name === "api") as any;
  expect(api.type).toBe("streamable-http");
  expect(api.requestOptions.headers["X-Test"]).toBe("1");
});

test("discoverLocalMcpServers parses a Claude Code-style JSON file with projects", () => {
  writeProject(
    "claude-code.json",
    JSON.stringify({
      mcpServers: {
        global: { command: "globalCmd" },
      },
      projects: {
        "/some/path": {
          mcpServers: {
            scoped: { command: "scopedCmd" },
          },
        },
      },
    }),
  );

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers.map((s) => s.name).sort()).toEqual([
    "global",
    "scoped",
  ]);
});

test("discoverLocalMcpServers parses a single-server JSON file using filename as name", () => {
  writeProject("solo.json", JSON.stringify({ command: "soloCmd" }));

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers).toHaveLength(1);
  expect(result.servers[0].name).toBe("solo");
});

test("discoverLocalMcpServers gives project entries precedence over global on name conflict", () => {
  writeProject(
    "project.yaml",
    `mcpServers:
  - name: shared
    command: project-cmd
`,
  );
  writeGlobal(
    "global.yaml",
    `mcpServers:
  - name: shared
    command: global-cmd
  - name: only-global
    command: global-only-cmd
`,
  );

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers.map((s) => s.name).sort()).toEqual([
    "only-global",
    "shared",
  ]);
  const shared = result.servers.find((s) => s.name === "shared") as any;
  expect(shared.command).toBe("project-cmd");
});

test("discoverLocalMcpServers warns on malformed JSON without throwing", () => {
  writeProject("broken.json", "{ this is not json");

  const result = discoverLocalMcpServers();
  expect(result.servers).toEqual([]);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toMatch(/Invalid JSON/);
});

test("discoverLocalMcpServers warns on JSON that matches no supported format", () => {
  writeProject("weird.json", JSON.stringify({ unrelated: true }));

  const result = discoverLocalMcpServers();
  expect(result.servers).toEqual([]);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toMatch(/doesn't match any supported MCP/);
});

test("discoverLocalMcpServers warns on YAML missing mcpServers array", () => {
  writeProject("missing.yaml", "name: foo\nversion: 1\n");

  const result = discoverLocalMcpServers();
  expect(result.servers).toEqual([]);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toMatch(/no top-level "mcpServers" array/);
});

test("discoverLocalMcpServers ignores unsupported extensions", () => {
  writeProject("readme.md", "# not a config");
  writeProject("backup.txt", "name: ignored");

  const result = discoverLocalMcpServers();
  expect(result.servers).toEqual([]);
  expect(result.warnings).toEqual([]);
});

test("discoverLocalMcpServers loads from global dir when project dir is absent", () => {
  writeGlobal(
    "global.yaml",
    `mcpServers:
  - name: just-global
    command: g
`,
  );

  const result = discoverLocalMcpServers();
  expect(result.warnings).toEqual([]);
  expect(result.servers).toHaveLength(1);
  expect(result.servers[0].name).toBe("just-global");
});
