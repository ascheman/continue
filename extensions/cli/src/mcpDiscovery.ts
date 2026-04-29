import * as fs from "fs";
import * as path from "path";

import {
  claudeCodeLikeConfigFileSchema,
  claudeDesktopLikeConfigFileSchema,
  convertJsonMcpConfigToYamlMcpConfig,
  type McpJsonConfig,
  type MCPServer,
  mcpServersJsonSchema,
  type McpServersJsonConfigRecord,
} from "@continuedev/config-yaml";
import * as YAML from "yaml";

import { env } from "./env.js";

const MCP_SERVERS_DIR = "mcpServers";
const SUPPORTED_EXTS = new Set([".json", ".yaml", ".yml"]);

export interface McpDiscoveryResult {
  servers: MCPServer[];
  warnings: string[];
}

/**
 * Discovers MCP servers from `.continue/mcpServers/` directories, mirroring the
 * IDE-side behaviour in `core/context/mcp/json/loadJsonMcpConfigs.ts`.
 *
 * Sources, in precedence order (first occurrence of a name wins):
 * 1. `<cwd>/.continue/mcpServers/` — project-scoped
 * 2. `<continueHome>/mcpServers/`  — user-global
 *
 * Recognised file formats:
 * - YAML standalone block: top-level `mcpServers:` array of MCPServer objects.
 * - JSON Continue native: a single MCP server config (filename becomes the name).
 * - JSON Claude Desktop:  `{ mcpServers: { name: { ... } } }`
 * - JSON Claude Code:     `{ mcpServers?, projects: { ...: { mcpServers? } } }`
 */
export function discoverLocalMcpServers(): McpDiscoveryResult {
  const warnings: string[] = [];
  const seen = new Set<string>();
  const servers: MCPServer[] = [];

  const dirs = [
    path.join(process.cwd(), ".continue", MCP_SERVERS_DIR),
    path.join(env.continueHome, MCP_SERVERS_DIR),
  ];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      warnings.push(`Failed to read MCP server directory ${dir}: ${errMsg(e)}`);
      continue;
    }

    for (const file of entries) {
      const ext = path.extname(file).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) continue;

      const filePath = path.join(dir, file);
      try {
        if (!fs.statSync(filePath).isFile()) continue;
      } catch {
        continue;
      }

      for (const server of parseFile(filePath, ext, warnings)) {
        if (!server.name || seen.has(server.name)) continue;
        seen.add(server.name);
        servers.push({ ...server, sourceFile: filePath });
      }
    }
  }

  return { servers, warnings };
}

function parseFile(
  filePath: string,
  ext: string,
  warnings: string[],
): MCPServer[] {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    warnings.push(`Failed to read ${filePath}: ${errMsg(e)}`);
    return [];
  }

  if (ext === ".yaml" || ext === ".yml") {
    return parseYamlBlock(filePath, content, warnings);
  }
  return parseJsonFile(filePath, content, warnings);
}

function parseYamlBlock(
  filePath: string,
  content: string,
  warnings: string[],
): MCPServer[] {
  let parsed: unknown;
  try {
    parsed = YAML.parse(content);
  } catch (e) {
    warnings.push(`Invalid YAML in ${filePath}: ${errMsg(e)}`);
    return [];
  }

  if (!parsed || typeof parsed !== "object") {
    warnings.push(`MCP YAML file ${filePath} is empty or not an object`);
    return [];
  }

  const block = parsed as { mcpServers?: unknown };
  if (!Array.isArray(block.mcpServers)) {
    warnings.push(
      `MCP YAML file ${filePath} has no top-level "mcpServers" array`,
    );
    return [];
  }

  const servers: MCPServer[] = [];
  for (const entry of block.mcpServers) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as MCPServer).name === "string"
    ) {
      servers.push(entry as MCPServer);
    } else {
      warnings.push(
        `Skipping malformed MCP server entry in ${filePath} (missing "name")`,
      );
    }
  }
  return servers;
}

function parseJsonFile(
  filePath: string,
  content: string,
  warnings: string[],
): MCPServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    warnings.push(`Invalid JSON in ${filePath}: ${errMsg(e)}`);
    return [];
  }

  // Try Claude Code format first — its schema is a superset of Claude Desktop's.
  const claudeCode = claudeCodeLikeConfigFileSchema.safeParse(parsed);
  if (claudeCode.success) {
    const out: MCPServer[] = [];
    if (claudeCode.data.mcpServers) {
      out.push(
        ...convertRecord(claudeCode.data.mcpServers, filePath, warnings),
      );
    }
    for (const project of Object.values(claudeCode.data.projects)) {
      if (project.mcpServers) {
        out.push(...convertRecord(project.mcpServers, filePath, warnings));
      }
    }
    return out;
  }

  const claudeDesktop = claudeDesktopLikeConfigFileSchema.safeParse(parsed);
  if (claudeDesktop.success) {
    return convertRecord(claudeDesktop.data.mcpServers, filePath, warnings);
  }

  const single = mcpServersJsonSchema.safeParse(parsed);
  if (single.success) {
    const name = path.basename(filePath, path.extname(filePath));
    return convertOne(name, single.data, filePath, warnings);
  }

  warnings.push(
    `MCP JSON file ${filePath} doesn't match any supported MCP configuration format`,
  );
  return [];
}

function convertRecord(
  record: McpServersJsonConfigRecord,
  filePath: string,
  warnings: string[],
): MCPServer[] {
  const out: MCPServer[] = [];
  for (const [name, jsonConfig] of Object.entries(record)) {
    out.push(...convertOne(name, jsonConfig, filePath, warnings));
  }
  return out;
}

function convertOne(
  name: string,
  jsonConfig: McpJsonConfig,
  filePath: string,
  warnings: string[],
): MCPServer[] {
  try {
    const { yamlConfig, warnings: convertWarnings } =
      convertJsonMcpConfigToYamlMcpConfig(name, jsonConfig);
    for (const w of convertWarnings) warnings.push(`${filePath}: ${w}`);
    return [yamlConfig];
  } catch (e) {
    warnings.push(
      `Failed to convert MCP server "${name}" from ${filePath}: ${errMsg(e)}`,
    );
    return [];
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
