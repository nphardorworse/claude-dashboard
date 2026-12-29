import { join } from "path";
import { PATHS, getSettingsPath } from "./paths";
import { readJsonFile } from "./file-io";
import type { EnableSource, SkillState } from "../../shared/types";

/** `skillOverrides` in a settings file: a skill's folder name to its state. */
export type SkillOverrides = Record<string, SkillState>;

type WithOverrides = { skillOverrides?: SkillOverrides; [key: string]: unknown };

/**
 * The file skill switches are saved to: the one Claude Code's own /skills
 * writes. In a project that is settings.local.json, which wins over the rest.
 */
export const getSkillSettingsPath = (projectPath?: string): string =>
  projectPath ? join(projectPath, ".claude", "settings.local.json") : PATHS.globalSettings;

/**
 * The key a skill id has in `skillOverrides`, or null for a plugin's skill
 * ("plugin:skill"): Claude Code only switches those with their plugin.
 */
export const toOverrideKey = (skillId: string): string | null => {
  if (skillId.startsWith("project:")) return skillId.slice("project:".length);
  return skillId.includes(":") ? null : skillId;
};

/** Whether Claude sees the skill in this state. */
export const isVisible = (state: SkillState): boolean => state === "on" || state === "name-only";

const readOverrides = async (path: string): Promise<SkillOverrides> =>
  (await readJsonFile<WithOverrides>(path))?.skillOverrides ?? {};

type SkillLayers = { global: SkillOverrides; project: SkillOverrides };

/** The overrides in force, with everything a project's own files say merged. */
export const readSkillLayers = async (projectPath?: string): Promise<SkillLayers> => ({
  global: await readOverrides(PATHS.globalSettings),
  project: projectPath
    ? {
        ...(await readOverrides(getSettingsPath(projectPath))),
        ...(await readOverrides(getSkillSettingsPath(projectPath))),
      }
    : {},
});

export const resolveSkill = (
  key: string,
  { global, project }: SkillLayers
): { state: SkillState; source: EnableSource } => {
  if (key in project) return { state: project[key], source: "project" };
  if (key in global) return { state: global[key], source: "global" };
  return { state: "on", source: "default" };
};

/** What a skill's state would be without the file switches are saved to. */
export const readInheritedOverrides = async (projectPath?: string): Promise<SkillOverrides> =>
  projectPath
    ? {
        ...(await readOverrides(PATHS.globalSettings)),
        ...(await readOverrides(getSettingsPath(projectPath))),
      }
    : {};

/**
 * Show skills to Claude or hide them. A skill that is already right keeps its
 * exact state ("name-only", "user-invocable-only"), and an override that only
 * repeats what the other files say is removed.
 */
export const applySkillVisibility = <T extends WithOverrides>(
  settings: T,
  wanted: Record<string, boolean>,
  inherited: SkillOverrides
): T => {
  const overrides = { ...settings.skillOverrides };
  for (const [key, visible] of Object.entries(wanted)) {
    if (isVisible(overrides[key] ?? inherited[key] ?? "on") === visible) continue;
    if (isVisible(inherited[key] ?? "on") === visible) delete overrides[key];
    else overrides[key] = visible ? "on" : "off";
  }
  const { skillOverrides: _, ...rest } = settings;
  return (Object.keys(overrides).length > 0 ? { ...rest, skillOverrides: overrides } : rest) as T;
};
