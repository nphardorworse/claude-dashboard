import { Hono } from "hono";
import { unlink } from "fs/promises";
import { dirname, join } from "path";
import { PATHS, getProjectPath, getSettingsPath } from "../lib/paths";
import { readJsonFile, writeJsonFile, assertValidJson, ensureDir, createBackup } from "../lib/file-io";
import { withFileLock } from "../lib/file-lock";
import { scanPlugins } from "../lib/plugin-scanner";
import { scanSkills } from "../lib/skill-scanner";
import {
  getEnabledKeys,
  isProfileActive,
  loadEffectiveState,
  readProfiles,
} from "../lib/active-profile";
import {
  applySkillVisibility,
  getSkillSettingsPath,
  readInheritedOverrides,
  toOverrideKey,
  type SkillOverrides,
} from "../lib/skill-overrides";
import { validateHooksMap } from "../lib/validation";
import { normalizeProfile, type ProfileFile } from "../lib/profile-file";
import type { HooksMap, ProfileEntry } from "../../shared/types";
import type { ClaudeJson, ProjectEntry } from "../lib/types";

type SettingsFile = {
  enabledPlugins?: Record<string, boolean>;
  skillOverrides?: SkillOverrides;
  hooks?: HooksMap;
  [key: string]: unknown;
};

const SAFE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

const validateProfileName = (name: string): boolean => {
  return SAFE_NAME_RE.test(name) && !name.includes("..");
};

const isToggleRecord = (val: unknown): val is Record<string, boolean> => {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return false;
  for (const v of Object.values(val as Record<string, unknown>)) {
    if (typeof v !== "boolean") return false;
  }
  return true;
};

const isStringArray = (val: unknown): val is string[] => {
  return Array.isArray(val) && val.every((v) => typeof v === "string");
};

/** Validate profile body fields that are present (returns error string or null). */
const validateProfileBody = (body: {
  plugins?: unknown;
  skills?: unknown;
  hooks?: unknown;
  enabledMcpServers?: unknown;
  disabledMcpServers?: unknown;
}): string | null => {
  if (body.plugins !== undefined && !isToggleRecord(body.plugins)) {
    return "plugins must be a { [id]: boolean } map";
  }
  if (body.skills !== undefined && !isToggleRecord(body.skills)) {
    return "skills must be a { [id]: boolean } map";
  }
  if (body.enabledMcpServers !== undefined && !isStringArray(body.enabledMcpServers)) {
    return "enabledMcpServers must be a string array";
  }
  if (body.disabledMcpServers !== undefined && !isStringArray(body.disabledMcpServers)) {
    return "disabledMcpServers must be a string array";
  }
  if (body.hooks !== undefined) {
    const hooksCheck = validateHooksMap(body.hooks);
    if (!hooksCheck.valid) return hooksCheck.error;
  }
  return null;
};

const profiles = new Hono();

// GET / — list all profiles with active detection
profiles.get("/", async (c) => {
  try {
    const projectPath = await getProjectPath(c);

    await ensureDir(PATHS.profilesDir);

    const [stored, state] = await Promise.all([readProfiles(), loadEffectiveState(projectPath)]);

    const entries: ProfileEntry[] = stored.map(({ name, profile }) => ({
      name,
      description: profile._description,
      pluginCount: getEnabledKeys(profile.enabledPlugins).length,
      skillCount: getEnabledKeys(profile.enabledSkills).length,
      hookEventCount: Object.keys(profile.hooks).length,
      mcpServerCount: profile.enabledMcpServers.length,
      plugins: profile.enabledPlugins,
      skills: profile.enabledSkills,
      hooks: profile.hooks,
      enabledMcpServers: profile.enabledMcpServers,
      disabledMcpServers: profile.disabledMcpServers,
      isActive: isProfileActive(profile, state),
    }));
    const activeProfile = entries.find((entry) => entry.isActive)?.name ?? null;

    return c.json({
      profiles: entries,
      activeProfile,
      scope: projectPath ? "project" : "global",
    });
  } catch (err) {
    console.error("GET /profiles error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

// POST /switch — activate a profile (global or project-scoped)
profiles.post("/switch", async (c) => {
  try {
    const projectPath = await getProjectPath(c);
    const settingsPath = getSettingsPath(projectPath);
    const { profileName } = await c.req.json<{ profileName: string }>();
    if (!validateProfileName(profileName)) {
      return c.json({ error: "Invalid profile name" }, 400);
    }
    const profileFilePath = join(PATHS.profilesDir, `${profileName}.json`);

    // A switch writes up to three files: check them all, and the profile,
    // before touching any, so it never stops halfway.
    await assertValidJson(
      profileFilePath,
      settingsPath,
      PATHS.globalSettings,
      PATHS.claudeJson,
      getSkillSettingsPath(projectPath)
    );

    const profile = normalizeProfile(await readJsonFile<unknown>(profileFilePath));
    if (!profile) {
      return c.json({ error: `Profile "${profileName}" not found` }, 404);
    }

    if (projectPath) {
      await ensureDir(dirname(settingsPath));
    }

    // Step 1: Write plugins + skills + hooks to settings.json (locked)
    // Capture original settings inside the lock for safe rollback if step 2 fails
    let originalSettings: SettingsFile | null = null;

    await withFileLock(settingsPath, async () => {
      originalSettings = await readJsonFile<SettingsFile>(settingsPath);
      const settings = originalSettings ?? {};

      // When project-scoped, read global settings so we can override
      // globally-enabled plugins/skills that aren't in the profile
      const globalSettings = projectPath
        ? await readJsonFile<SettingsFile>(PATHS.globalSettings)
        : null;

      const updatedPlugins: Record<string, boolean> = {};
      for (const key of Object.keys(settings.enabledPlugins ?? {})) {
        updatedPlugins[key] = false;
      }
      if (globalSettings) {
        for (const [key, val] of Object.entries(globalSettings.enabledPlugins ?? {})) {
          if (val && !(key in profile.enabledPlugins)) {
            updatedPlugins[key] = false;
          }
        }
      }
      for (const [key, val] of Object.entries(profile.enabledPlugins)) {
        updatedPlugins[key] = val;
      }

      const updatedSettings: Record<string, unknown> = {
        ...settings,
        enabledPlugins: updatedPlugins,
      };

      // A profile without hooks says nothing about them: keep what's there.
      if (Object.keys(profile.hooks).length > 0) updatedSettings.hooks = profile.hooks;

      await writeJsonFile(settingsPath, updatedSettings);
    });

    // Step 2: Toggle MCP state in ~/.claude.json (locked separately)
    if (profile.enabledMcpServers.length > 0 || profile.disabledMcpServers.length > 0) {
      await withFileLock(PATHS.claudeJson, async () => {
        const claudeJson = (await readJsonFile<ClaudeJson>(PATHS.claudeJson)) ?? {};

        if (!projectPath) {
          const active = claudeJson.mcpServers ?? {};
          const disabled = claudeJson.disabledMcpServers ?? {};

          for (const name of profile.enabledMcpServers) {
            if (disabled[name]) {
              active[name] = disabled[name];
              delete disabled[name];
            }
          }
          for (const name of profile.disabledMcpServers) {
            if (active[name]) {
              disabled[name] = active[name];
              delete active[name];
            }
          }

          claudeJson.mcpServers = active;
          claudeJson.disabledMcpServers = disabled;
        } else {
          const projects = claudeJson.projects ?? {};
          const projEntry = (projects[projectPath] ?? {}) as ProjectEntry;

          const disabledSet = new Set(projEntry.disabledMcpServers ?? []);

          for (const name of profile.enabledMcpServers) {
            disabledSet.delete(name);
          }
          for (const name of profile.disabledMcpServers) {
            disabledSet.add(name);
          }

          projEntry.disabledMcpServers = Array.from(disabledSet);
          projects[projectPath] = projEntry;
          claudeJson.projects = projects;
        }

        await writeJsonFile(PATHS.claudeJson, claudeJson);
      }).catch(async (mcpErr: unknown) => {
        // Rollback step 1 to avoid inconsistent state
        await withFileLock(settingsPath, async () => {
          if (originalSettings !== null) {
            await writeJsonFile(settingsPath, originalSettings);
          } else {
            // File didn't exist before — remove the one we created
            await unlink(settingsPath).catch(() => {});
          }
        });
        throw mcpErr;
      });
    }

    // Step 3: Show or hide the skills the profile names. Last, because in a
    // project they live in a file of their own.
    const wantedSkills: Record<string, boolean> = {};
    for (const [id, visible] of Object.entries(profile.enabledSkills)) {
      const key = toOverrideKey(id);
      if (key !== null) wantedSkills[key] = visible;
    }
    if (Object.keys(wantedSkills).length > 0) {
      const skillSettingsPath = getSkillSettingsPath(projectPath);
      await withFileLock(skillSettingsPath, async () => {
        const settings = (await readJsonFile<SettingsFile>(skillSettingsPath)) ?? {};
        const inherited = await readInheritedOverrides(projectPath);
        await writeJsonFile(skillSettingsPath, applySkillVisibility(settings, wantedSkills, inherited));
      });
    }

    const pluginCount = getEnabledKeys(profile.enabledPlugins).length;
    return c.json({ ok: true, pluginCount });
  } catch (err) {
    console.error("POST /profiles/switch error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

// POST / — create a new profile
profiles.post("/", async (c) => {
  try {
    const body = await c.req.json<{
      name: string;
      description: string;
      plugins: Record<string, boolean>;
      skills: Record<string, boolean>;
      hooks: HooksMap;
      enabledMcpServers: string[];
      disabledMcpServers: string[];
    }>();
    const { name, description, plugins, skills, hooks: hooksData,
            enabledMcpServers, disabledMcpServers } = body;

    if (!validateProfileName(name)) {
      return c.json({ error: "Invalid profile name" }, 400);
    }

    if (!plugins || !isToggleRecord(plugins)) {
      return c.json({ error: "plugins is required and must be a { [id]: boolean } map" }, 400);
    }

    const bodyError = validateProfileBody({ skills, hooks: hooksData, enabledMcpServers, disabledMcpServers });
    if (bodyError) return c.json({ error: bodyError }, 400);

    await ensureDir(PATHS.profilesDir);
    const filePath = join(PATHS.profilesDir, `${name}.json`);

    return await withFileLock(filePath, async () => {
      const existing = await readJsonFile<ProfileFile>(filePath);
      if (existing) {
        return c.json({ error: `Profile "${name}" already exists` }, 409);
      }

      const data: ProfileFile = {
        _description: description,
        enabledPlugins: plugins,
        enabledSkills: skills ?? {},
        hooks: hooksData ?? {},
        enabledMcpServers: enabledMcpServers ?? [],
        disabledMcpServers: disabledMcpServers ?? [],
      };
      await writeJsonFile(filePath, data);

      return c.json({ ok: true });
    });
  } catch (err) {
    console.error("POST /profiles error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

// POST /save-current — snapshot current settings as a profile
profiles.post("/save-current", async (c) => {
  try {
    const projectPath = await getProjectPath(c);
    const { name, description } = await c.req.json<{
      name: string;
      description: string;
    }>();
    if (!validateProfileName(name)) {
      return c.json({ error: "Invalid profile name" }, 400);
    }

    // Use scanners to get resolved enabled state (not raw settings)
    const [pluginList, skillList] = await Promise.all([
      projectPath ? scanPlugins(getSettingsPath(projectPath)) : scanPlugins(),
      scanSkills(
        projectPath ? getSettingsPath(projectPath) : undefined,
        projectPath
      ),
    ]);

    const enabledPluginsOnly: Record<string, boolean> = {};
    for (const p of pluginList) {
      if (p.enabled) enabledPluginsOnly[p.id] = true;
    }

    // Your own skills, on and off: a plugin's skills follow the plugin.
    const ownSkills: Record<string, boolean> = {};
    for (const s of skillList) {
      if (s.source !== "plugin") ownSkills[s.id] = s.enabled;
    }

    const state = await loadEffectiveState(projectPath);

    await ensureDir(PATHS.profilesDir);
    const filePath = join(PATHS.profilesDir, `${name}.json`);

    return await withFileLock(filePath, async () => {
      const existing = await readJsonFile<ProfileFile>(filePath);
      if (existing) {
        return c.json({ error: `Profile "${name}" already exists` }, 409);
      }

      const data: ProfileFile = {
        _description: description,
        enabledPlugins: enabledPluginsOnly,
        enabledSkills: ownSkills,
        hooks: state.hooks,
        enabledMcpServers: Array.from(state.enabledMcpServers),
        disabledMcpServers: Array.from(state.disabledMcpServers),
      };
      await writeJsonFile(filePath, data);

      return c.json({ ok: true });
    });
  } catch (err) {
    console.error("POST /profiles/save-current error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

// PUT /:name — update an existing profile
profiles.put("/:name", async (c) => {
  try {
    const name = c.req.param("name");
    if (!validateProfileName(name)) {
      return c.json({ error: "Invalid profile name" }, 400);
    }

    const filePath = join(PATHS.profilesDir, `${name}.json`);

    const body = await c.req.json<{
      description?: string;
      plugins?: Record<string, boolean>;
      skills?: Record<string, boolean>;
      hooks?: HooksMap;
      enabledMcpServers?: string[];
      disabledMcpServers?: string[];
    }>();

    const bodyError = validateProfileBody(body);
    if (bodyError) return c.json({ error: bodyError }, 400);

    return await withFileLock(filePath, async () => {
      const existing = normalizeProfile(await readJsonFile<unknown>(filePath));
      if (!existing) {
        return c.json({ error: `Profile "${name}" not found` }, 404);
      }

      // Spread first so keys other tools add survive.
      const updated = {
        ...existing,
        _description: body.description ?? existing._description,
        enabledPlugins: body.plugins ?? existing.enabledPlugins,
        enabledSkills: body.skills ?? existing.enabledSkills,
        hooks: body.hooks ?? existing.hooks,
        enabledMcpServers: body.enabledMcpServers ?? existing.enabledMcpServers,
        disabledMcpServers: body.disabledMcpServers ?? existing.disabledMcpServers,
      };
      await writeJsonFile(filePath, updated);

      return c.json({ ok: true });
    });
  } catch (err) {
    console.error("PUT /profiles/:name error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

// DELETE /:name — delete a profile
profiles.delete("/:name", async (c) => {
  try {
    const name = c.req.param("name");

    if (!validateProfileName(name)) {
      return c.json({ error: "Invalid profile name" }, 400);
    }

    const filePath = join(PATHS.profilesDir, `${name}.json`);
    await createBackup(filePath);
    await unlink(filePath);

    return c.json({ ok: true });
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return c.json({ error: "Profile not found" }, 404);
    }
    console.error("DELETE /profiles/:name error:", err);
    const message = err instanceof Error ? err.message : "Unknown error";
    return c.json({ error: message }, 500);
  }
});

export { profiles };
