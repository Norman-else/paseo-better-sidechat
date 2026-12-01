import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse, resolve, sep } from "node:path";

export const STARTER_TEMP_DIR_PREFIX = "paseo-sidechat-starters-";
export const STARTER_WORKSPACE_TITLE = "Sidechat Follow-up Suggestions";

export interface StarterProjectLike {
  projectId: string;
  projectRootPath: string;
  projectDisplayName?: string;
}

export interface StarterWorkspaceSnapshotLike {
  id: string;
  projectId: string;
}

export interface StarterTempWorkspaceHandle<TAgentCreateOptions = unknown, TAgentHandle = unknown> {
  readonly id: string;
  readonly agents: {
    create(options: TAgentCreateOptions): Promise<TAgentHandle>;
  };
  archive(): Promise<unknown>;
}

export interface StarterWorkspaceHostApi<TAgentCreateOptions = unknown, TAgentHandle = unknown> {
  workspaces: {
    ref(workspaceId: string): {
      refresh(): Promise<StarterWorkspaceSnapshotLike | null>;
      archive(): Promise<unknown>;
    };
    create(options: {
      source: {
        kind: "directory";
        path: string;
        projectId?: string;
      };
      background?: boolean;
      title?: string;
    }): Promise<StarterTempWorkspaceHandle<TAgentCreateOptions, TAgentHandle>>;
  };
  projects: {
    list(): Promise<{ projects: ReadonlyArray<StarterProjectLike> }>;
  };
}

export interface ResolveStarterHostProjectIdInput {
  paseo: Pick<StarterWorkspaceHostApi, "workspaces" | "projects">;
  preferredProjectId?: string | null;
  mainWorkspaceId?: string | null;
  workspaceId?: string | null;
  effectiveCwd?: string | null;
  excludeProjectId?: string | null;
}

function normalizePathSafe(rawPath: string): string {
  const resolved = resolve(rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isLeakedStarterTempProject(project: StarterProjectLike): boolean {
  const display = project.projectDisplayName?.trim() ?? "";
  if (display.startsWith(STARTER_TEMP_DIR_PREFIX)) return true;
  const base = basename(project.projectRootPath || "");
  return base.startsWith(STARTER_TEMP_DIR_PREFIX);
}

function findMatchingProjectIdByPath(
  effectiveCwd: string,
  projects: ReadonlyArray<StarterProjectLike>,
  excludeProjectId?: string | null,
): string | null {
  const targetPath = normalizePathSafe(effectiveCwd);
  const homePath = normalizePathSafe(homedir());
  let bestEnclosing: { projectId: string; rootLength: number } | null = null;

  for (const project of projects) {
    const projectId = project.projectId?.trim();
    if (!projectId || projectId === excludeProjectId) continue;
    if (!project.projectRootPath?.trim() || isLeakedStarterTempProject(project)) continue;

    const rootPath = normalizePathSafe(project.projectRootPath);
    if (rootPath === targetPath) {
      return projectId;
    }

    // Never treat filesystem root or home directory as a generic enclosing project.
    if (rootPath === homePath || parse(rootPath).root === rootPath) {
      continue;
    }

    const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
    if (targetPath.startsWith(prefix)) {
      if (!bestEnclosing || rootPath.length > bestEnclosing.rootLength) {
        bestEnclosing = { projectId, rootLength: rootPath.length };
      }
    }
  }

  return bestEnclosing?.projectId ?? null;
}

/**
 * Resolves the existing Paseo projectId that owns the main session so the ephemeral starter
 * helper workspace can be attached to it instead of letting Paseo auto-register a new
 * `paseo-sidechat-starters-*` project in the Projects list.
 */
export async function resolveStarterHostProjectId(
  input: ResolveStarterHostProjectIdInput,
): Promise<{ projectId: string | null; fromPreferred: boolean }> {
  const excluded = input.excludeProjectId?.trim() || null;
  const preferred = input.preferredProjectId?.trim() || null;
  const mainWsId = input.mainWorkspaceId?.trim() || null;
  const panelWsId = input.workspaceId?.trim() || null;

  const canTrustPreferredDirectly =
    Boolean(preferred) &&
    preferred !== excluded &&
    (!mainWsId || !panelWsId || mainWsId === panelWsId);

  if (canTrustPreferredDirectly && preferred) {
    return { projectId: preferred, fromPreferred: true };
  }

  const candidateWorkspaceIds: string[] = [];
  if (mainWsId) candidateWorkspaceIds.push(mainWsId);
  if (panelWsId && panelWsId !== mainWsId) candidateWorkspaceIds.push(panelWsId);

  for (const wsId of candidateWorkspaceIds) {
    const snapshot = await input.paseo.workspaces
      .ref(wsId)
      .refresh()
      .catch(() => null);
    const resolvedId = snapshot?.projectId?.trim() || null;
    if (resolvedId && resolvedId !== excluded) {
      return { projectId: resolvedId, fromPreferred: false };
    }
  }

  if (preferred && preferred !== excluded) {
    return { projectId: preferred, fromPreferred: true };
  }

  const effectiveCwd = input.effectiveCwd?.trim() || null;
  if (effectiveCwd) {
    const listed = await input.paseo.projects.list().catch(() => null);
    if (listed && Array.isArray(listed.projects)) {
      const matched = findMatchingProjectIdByPath(effectiveCwd, listed.projects, excluded);
      if (matched) {
        return { projectId: matched, fromPreferred: false };
      }
    }
  }

  return { projectId: null, fromPreferred: false };
}

/**
 * Runs an ephemeral starter-generation callback inside a fresh empty temporary directory backed
 * by a `background: true` workspace attached to the main session's existing Paseo project.
 *
 * Attaching to an existing `projectId` prevents Paseo's `createWorkspaceForDirectory` from
 * calling `findOrCreateProjectForDirectory(isolatedCwd)` and leaving stale
 * `paseo-sidechat-starters-*` entries in the Projects list.
 *
 * If no active host project can be resolved, returns `null` without creating a temp directory
 * or orphan project so the caller falls back cleanly to local contextual starters.
 */
export async function runInIsolatedStarterWorkspace<
  TAgentCreateOptions,
  TAgentHandle,
  TResult,
>(input: {
  paseo: StarterWorkspaceHostApi<TAgentCreateOptions, TAgentHandle>;
  preferredProjectId?: string | null;
  mainWorkspaceId?: string | null;
  workspaceId?: string | null;
  effectiveCwd?: string | null;
  createTempDir?: () => string;
  removeTempDir?: (dir: string) => void;
  run: (ctx: {
    tempWorkspace: StarterTempWorkspaceHandle<TAgentCreateOptions, TAgentHandle>;
    isolatedCwd: string;
    hostProjectId: string;
  }) => Promise<TResult>;
}): Promise<TResult | null> {
  const initialResolution = await resolveStarterHostProjectId({
    paseo: input.paseo,
    preferredProjectId: input.preferredProjectId,
    mainWorkspaceId: input.mainWorkspaceId,
    workspaceId: input.workspaceId,
    effectiveCwd: input.effectiveCwd,
  });

  let hostProjectId = initialResolution.projectId;
  if (!hostProjectId) {
    return null;
  }

  const createTempDir =
    input.createTempDir ?? (() => mkdtempSync(join(tmpdir(), STARTER_TEMP_DIR_PREFIX)));
  const removeTempDir =
    input.removeTempDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));

  let isolatedCwd: string | null = null;
  let tempWorkspace: StarterTempWorkspaceHandle<TAgentCreateOptions, TAgentHandle> | null = null;

  try {
    isolatedCwd = createTempDir();

    const createWorkspaceForProject = (projectId: string) =>
      input.paseo.workspaces.create({
        source: {
          kind: "directory",
          path: isolatedCwd!,
          projectId,
        },
        background: true,
        title: STARTER_WORKSPACE_TITLE,
      });

    try {
      tempWorkspace = await createWorkspaceForProject(hostProjectId);
    } catch (err) {
      if (!initialResolution.fromPreferred) {
        throw err;
      }
      const refreshed = await resolveStarterHostProjectId({
        paseo: input.paseo,
        preferredProjectId: null,
        mainWorkspaceId: input.mainWorkspaceId,
        workspaceId: input.workspaceId,
        effectiveCwd: input.effectiveCwd,
        excludeProjectId: hostProjectId,
      });
      if (!refreshed.projectId) {
        throw err;
      }
      hostProjectId = refreshed.projectId;
      tempWorkspace = await createWorkspaceForProject(hostProjectId);
    }

    return await input.run({
      tempWorkspace,
      isolatedCwd,
      hostProjectId,
    });
  } finally {
    const tempWorkspaceId = tempWorkspace?.id ?? null;
    if (
      tempWorkspaceId &&
      tempWorkspaceId !== input.workspaceId &&
      tempWorkspaceId !== input.mainWorkspaceId
    ) {
      await tempWorkspace!.archive().catch(() =>
        input.paseo.workspaces
          .ref(tempWorkspaceId)
          .archive()
          .catch(() => {}),
      );
    }
    if (isolatedCwd) {
      try {
        removeTempDir(isolatedCwd);
      } catch {
        // Best-effort cleanup of the empty temporary directory.
      }
    }
  }
}
