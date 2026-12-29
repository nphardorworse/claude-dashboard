import { Hono } from "hono";
import { PATHS, getProjectPath, getSettingsPath, getMcpJsonPath } from "../lib/paths";
import { readJsonFile } from "../lib/file-io";
import { scanPlugins } from "../lib/plugin-scanner";
import { scanSkills } from "../lib/skill-scanner";
import { findActiveProfile } from "../lib/active-profile";
import { getTokenLevel, getOverallTokenLevel, DEFAULT_CONTEXT_WINDOW, detectContextWindowFromSessions } from "../lib/cost-estimator";
import { getAllSessions } from "../lib/session-scanner";
import type {
  HealthResponse,
  HealthWarning,
  TopPluginByCost,
} from "../../shared/types";
import type { ClaudeJson } from "../lib/types";

type SettingsJson = {
  enabledPlugins?: Record<string, boolean>;
  hooks?: Record<string, unknown[]>;
  [key: string]: unknown;
};

type HookEntry = {
  matcher?: string;
  hooks?: Array<{ type?: string; command?: string }>;
};

const countHookCommands = (hooks: Record<string, unknown[]>): number => {
  let total = 0;
  for (const entries of Object.values(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const hookEntry = entry as HookEntry;
      if (Array.isArray(hookEntry.hooks)) {
        total += hookEntry.hooks.length;
      }
    }
  }
  return total;
};

type DashboardConfig = {
  contextWindowSize?: number | null;
  [key: string]: unknown;
};

// Detecting the context window means finding the model used most in the last
// 7 days, which needs session data. getAllSessions() parses every transcript
// (gigabytes here), so /api/health — polled every 5s — was re-scanning on every
// request and the scans piled up (7–30s "Loading health data…" that never
// settled). Cache the detected value with stale-while-revalidate: the window
// changes rarely, so serve the last value instantly and refresh in the
// background at most once per 5 min, coalescing concurrent callers.
const CONTEXT_WINDOW_TTL_MS = 5 * 60 * 1000;
let cachedContextWindow = DEFAULT_CONTEXT_WINDOW;
let contextWindowComputedAt = 0;
let contextWindowRefresh: Promise<number> | null = null;

const refreshContextWindow = async (): Promise<number> => {
  let result = DEFAULT_CONTEXT_WINDOW;
  try {
    const sessions = await getAllSessions();
    const detected = detectContextWindowFromSessions(sessions);
    if (detected != null) result = detected;
  } catch {
    // keep default
  }
  cachedContextWindow = result;
  contextWindowComputedAt = Date.now();
  return result;
};

const resolveContextWindow = async (): Promise<number> => {
  const config = await readJsonFile<DashboardConfig>(PATHS.dashboardConfig);
  const override = config?.contextWindowSize;
  if (override != null) return override;

  const age = Date.now() - contextWindowComputedAt;
  const stale = contextWindowComputedAt === 0 || age >= CONTEXT_WINDOW_TTL_MS;
  if (stale && !contextWindowRefresh) {
    contextWindowRefresh = refreshContextWindow().finally(() => {
      contextWindowRefresh = null;
    });
  }

  // Never block health on a transcript scan. Serve the cached value immediately
  // (the default until the first background refresh lands a few seconds after
  // startup, then the detected value). The Overview's next 5s poll picks it up.
  return cachedContextWindow;
};

const findDuplicatePlugins = (
  enabledPlugins: Record<string, boolean>
): string[] => {
  const nameToEntries = new Map<string, string[]>();

  for (const [id, enabled] of Object.entries(enabledPlugins)) {
    if (!enabled) continue;
    const atIndex = id.indexOf("@");
    const name = atIndex === -1 ? id : id.slice(0, atIndex);
    const existing = nameToEntries.get(name) ?? [];
    existing.push(id);
    nameToEntries.set(name, existing);
  }

  const duplicates: string[] = [];
  for (const [name, entries] of nameToEntries) {
    if (entries.length > 1) {
      duplicates.push(name);
    }
  }

  return duplicates;
};

const health = new Hono();

health.get("/", async (c) => {
  try {
    const projectPath = await getProjectPath(c);
    const settingsPath = projectPath
      ? getSettingsPath(projectPath)
      : PATHS.globalSettings;

    const [settings, claudeJson, pluginList, contextWindowSize] = await Promise.all([
      readJsonFile<SettingsJson>(settingsPath),
      readJsonFile<ClaudeJson>(PATHS.claudeJson),
      projectPath ? scanPlugins(getSettingsPath(projectPath)) : scanPlugins(),
      resolveContextWindow(),
    ]);

    // Scan skills to compute accurate per-plugin active token counts
    const skillList = await scanSkills(
      projectPath ? getSettingsPath(projectPath) : undefined,
      projectPath
    );

    // Build a map of pluginId -> sum of enabled skill tokens
    const enabledSkillTokensByPlugin = new Map<string, number>();
    for (const skill of skillList) {
      if (!skill.enabled || !skill.pluginId) continue;
      const current = enabledSkillTokensByPlugin.get(skill.pluginId) ?? 0;
      enabledSkillTokensByPlugin.set(skill.pluginId, current + skill.estimatedTokens);
    }

    // Compute activeEstimatedTokens and recalculate tokenLevel for each plugin
    for (const plugin of pluginList) {
      const skillTokens = enabledSkillTokensByPlugin.get(plugin.id) ?? 0;
      plugin.activeEstimatedTokens = plugin.baseEstimatedTokens + skillTokens;
      plugin.tokenLevel = getTokenLevel(plugin.activeEstimatedTokens, contextWindowSize);
    }

    const enabledPlugins = settings?.enabledPlugins ?? {};
    const hooks = settings?.hooks ?? {};

    // MCP servers: global from ~/.claude.json + project .mcp.json if scoped
    const globalMcpServers = claudeJson?.mcpServers ?? {};
    let projectMcpServers: Record<string, unknown> = {};
    if (projectPath) {
      const projectMcpJson = await readJsonFile<ClaudeJson>(
        getMcpJsonPath(projectPath)
      );
      projectMcpServers = projectMcpJson?.mcpServers ?? {};

      // Also check ~/.claude.json projects[path].mcpServers
      const claudeJsonProjects =
        (claudeJson as Record<string, unknown> | null)?.projects as
          | Record<string, { mcpServers?: Record<string, unknown> }>
          | undefined;
      const projectEntry = claudeJsonProjects?.[projectPath];
      if (projectEntry?.mcpServers) {
        projectMcpServers = {
          ...projectMcpServers,
          ...projectEntry.mcpServers,
        };
      }
    }
    const mcpServers = projectPath
      ? { ...globalMcpServers, ...projectMcpServers }
      : globalMcpServers;

    // Plugin counts
    const activePlugins = pluginList.filter((p) => p.enabled).length;
    const totalPlugins = pluginList.length;

    // MCP server count
    const activeMcpServers = Object.keys(mcpServers).length;

    // Hook counts
    const hookEventCount = Object.keys(hooks).length;
    const totalHookCommands = countHookCommands(
      hooks as Record<string, unknown[]>
    );

    // Token estimation (only enabled plugins, using active skill tokens)
    const estimatedTokensPerTurn = pluginList
      .filter((p) => p.enabled)
      .reduce((sum, p) => sum + p.activeEstimatedTokens, 0);

    const tokenBudgetLevel = getOverallTokenLevel(estimatedTokensPerTurn, contextWindowSize);

    // Active profile detection
    const activeProfile = await findActiveProfile(projectPath);

    // Build warnings
    const warnings: HealthWarning[] = [];

    if (tokenBudgetLevel === "high") {
      warnings.push({
        level: "warning",
        message: `High token usage: ~${Math.round(estimatedTokensPerTurn / 1000)}k tokens/turn from enabled plugins. Consider disabling unused plugins.`,
        category: "cost",
      });
    }

    const duplicates = findDuplicatePlugins(enabledPlugins);
    for (const name of duplicates) {
      warnings.push({
        level: "warning",
        message: `Duplicate plugin "${name}" enabled from multiple marketplaces.`,
        category: "plugins",
      });
    }

    if (hookEventCount > 5) {
      warnings.push({
        level: "warning",
        message: `${hookEventCount} hook event types active. High hook count may slow down operations.`,
        category: "hooks",
      });
    }

    warnings.push({
      level: "info",
      message: activeProfile
        ? `Active profile: "${activeProfile}" (${activePlugins} plugins)`
        : `No matching profile (${activePlugins} plugins active)`,
      category: "plugins",
    });

    if (activeMcpServers > 0) {
      warnings.push({
        level: "info",
        message: `${activeMcpServers} MCP server${activeMcpServers === 1 ? "" : "s"} configured in ~/.claude.json`,
        category: "mcp",
      });
    }

    // Top plugins by cost (top 10, enabled only, sorted by active cost descending)
    const topPluginsByCost: TopPluginByCost[] = pluginList
      .filter((p) => p.enabled)
      .sort((a, b) => b.activeEstimatedTokens - a.activeEstimatedTokens)
      .slice(0, 10)
      .map((p) => ({
        name: p.name,
        estimatedTokens: p.activeEstimatedTokens,
        tokenLevel: p.tokenLevel,
      }));

    const response: HealthResponse = {
      scope: projectPath ?? null,
      summary: {
        activePlugins,
        totalPlugins,
        activeMcpServers,
        hookEventCount,
        totalHookCommands,
        estimatedTokensPerTurn,
        tokenBudgetLevel,
        activeProfile,
        contextWindowSize,
      },
      warnings,
      topPluginsByCost,
    };

    return c.json(response);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

export { health };
