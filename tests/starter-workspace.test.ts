import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  resolveStarterHostProjectId,
  runInIsolatedStarterWorkspace,
  STARTER_WORKSPACE_TITLE,
  type StarterProjectLike,
  type StarterTempWorkspaceHandle,
  type StarterWorkspaceHostApi,
  type StarterWorkspaceSnapshotLike,
} from "../server/starter-workspace";

function createMockPaseo(options: {
  workspacesById?: Record<string, StarterWorkspaceSnapshotLike | null>;
  projects?: StarterProjectLike[];
  onCreateWorkspace?: (input: {
    source: { kind: "directory"; path: string; projectId?: string };
    background?: boolean;
    title?: string;
  }) => Promise<StarterTempWorkspaceHandle> | StarterTempWorkspaceHandle;
}) {
  const refreshedWorkspaceIds: string[] = [];
  const archivedWorkspaceIds: string[] = [];
  const createdWorkspaceInputs: Array<{
    source: { kind: "directory"; path: string; projectId?: string };
    background?: boolean;
    title?: string;
  }> = [];
  let listedProjectsCount = 0;

  const paseo: StarterWorkspaceHostApi = {
    workspaces: {
      ref(workspaceId: string) {
        return {
          async refresh() {
            refreshedWorkspaceIds.push(workspaceId);
            return options.workspacesById?.[workspaceId] ?? null;
          },
          async archive() {
            archivedWorkspaceIds.push(workspaceId);
          },
        };
      },
      async create(input) {
        createdWorkspaceInputs.push(input);
        if (options.onCreateWorkspace) {
          return options.onCreateWorkspace(input);
        }
        const tempId = `wks_temp_${createdWorkspaceInputs.length}`;
        return {
          id: tempId,
          agents: {
            async create() {
              return { id: "agt_temp" };
            },
          },
          async archive() {
            archivedWorkspaceIds.push(tempId);
          },
        };
      },
    },
    projects: {
      async list() {
        listedProjectsCount += 1;
        return { projects: options.projects ?? [] };
      },
    },
  };

  return {
    paseo,
    refreshedWorkspaceIds,
    archivedWorkspaceIds,
    createdWorkspaceInputs,
    get listedProjectsCount() {
      return listedProjectsCount;
    },
  };
}

test("runInIsolatedStarterWorkspace attaches isolated temp cwd to existing projectId and cleans up", async () => {
  const mock = createMockPaseo({});
  let capturedIsolatedCwd = "";
  let capturedHostProjectId = "";

  const result = await runInIsolatedStarterWorkspace({
    paseo: mock.paseo,
    preferredProjectId: "prj_existing_repo",
    mainWorkspaceId: "wks_main",
    workspaceId: "wks_main",
    effectiveCwd: "/repos/app",
    run: async ({ tempWorkspace, isolatedCwd, hostProjectId }) => {
      capturedIsolatedCwd = isolatedCwd;
      capturedHostProjectId = hostProjectId;
      assert.equal(existsSync(isolatedCwd), true);
      assert.equal(tempWorkspace.id, "wks_temp_1");
      return "ok";
    },
  });

  assert.equal(result, "ok");
  assert.equal(capturedHostProjectId, "prj_existing_repo");
  assert.equal(mock.createdWorkspaceInputs.length, 1);
  assert.deepEqual(mock.createdWorkspaceInputs[0], {
    source: {
      kind: "directory",
      path: capturedIsolatedCwd,
      projectId: "prj_existing_repo",
    },
    background: true,
    title: STARTER_WORKSPACE_TITLE,
  });
  assert.deepEqual(mock.archivedWorkspaceIds, ["wks_temp_1"]);
  assert.equal(existsSync(capturedIsolatedCwd), false);
  // Used preferred projectId directly without extra daemon roundtrips.
  assert.deepEqual(mock.refreshedWorkspaceIds, []);
  assert.equal(mock.listedProjectsCount, 0);
});

test("resolveStarterHostProjectId resolves via workspace refresh when preferredProjectId is omitted or cross-workspace", async () => {
  const mock = createMockPaseo({
    workspacesById: {
      wks_main: { id: "wks_main", projectId: "prj_main" },
      wks_panel: { id: "wks_panel", projectId: "prj_panel" },
    },
  });

  const withoutPreferred = await resolveStarterHostProjectId({
    paseo: mock.paseo,
    mainWorkspaceId: "wks_main",
    workspaceId: "wks_main",
  });
  assert.deepEqual(withoutPreferred, { projectId: "prj_main", fromPreferred: false });

  const crossWorkspace = await resolveStarterHostProjectId({
    paseo: mock.paseo,
    preferredProjectId: "prj_panel",
    mainWorkspaceId: "wks_main",
    workspaceId: "wks_panel",
  });
  assert.deepEqual(crossWorkspace, { projectId: "prj_main", fromPreferred: false });
});

test("resolveStarterHostProjectId falls back to deepest enclosing non-leaked project path", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "starter-project-match-test-"));
  try {
    const parentRepo = join(sandbox, "workspace");
    const nestedRepo = join(parentRepo, "packages", "web");
    const subDir = join(nestedRepo, "src");
    const leakedDir = join(sandbox, "paseo-sidechat-starters-abc123");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(leakedDir, { recursive: true });

    const mock = createMockPaseo({
      projects: [
        { projectId: "prj_home", projectRootPath: homedir(), projectDisplayName: "home" },
        { projectId: "prj_parent", projectRootPath: parentRepo, projectDisplayName: "workspace" },
        { projectId: "prj_nested", projectRootPath: nestedRepo, projectDisplayName: "web" },
        {
          projectId: "prj_leaked",
          projectRootPath: leakedDir,
          projectDisplayName: "paseo-sidechat-starters-abc123",
        },
      ],
    });

    const nestedMatch = await resolveStarterHostProjectId({
      paseo: mock.paseo,
      mainWorkspaceId: "wks_missing",
      effectiveCwd: subDir,
    });
    assert.deepEqual(nestedMatch, { projectId: "prj_nested", fromPreferred: false });

    // Must never attach to a leaked paseo-sidechat-starters-* project entry.
    const leakedMatch = await resolveStarterHostProjectId({
      paseo: mock.paseo,
      effectiveCwd: leakedDir,
    });
    assert.deepEqual(leakedMatch, { projectId: null, fromPreferred: false });

    // Must never treat homedir as a generic enclosing project for arbitrary subpaths.
    const underHomeNotExact = await resolveStarterHostProjectId({
      paseo: mock.paseo,
      effectiveCwd: join(homedir(), "nonexistent-random-subdir-xyz"),
    });
    assert.deepEqual(underHomeNotExact, { projectId: null, fromPreferred: false });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("runInIsolatedStarterWorkspace retries once with refreshed projectId when preferredProjectId is stale", async () => {
  let attempts = 0;
  const archived: string[] = [];

  const mock = createMockPaseo({
    workspacesById: {
      wks_main: { id: "wks_main", projectId: "prj_fresh" },
    },
    onCreateWorkspace: async (input) => {
      attempts += 1;
      if (input.source.projectId === "prj_stale") {
        throw new Error("Archived project: prj_stale");
      }
      return {
        id: "wks_temp_retry",
        agents: {
          async create() {
            return { id: "agt_temp" };
          },
        },
        async archive() {
          archived.push("wks_temp_retry");
        },
      };
    },
  });

  const result = await runInIsolatedStarterWorkspace({
    paseo: mock.paseo,
    preferredProjectId: "prj_stale",
    mainWorkspaceId: "wks_main",
    workspaceId: "wks_main",
    run: async ({ hostProjectId }) => hostProjectId,
  });

  assert.equal(result, "prj_fresh");
  assert.equal(attempts, 2);
  assert.deepEqual(archived, ["wks_temp_retry"]);
});

test("runInIsolatedStarterWorkspace archives temp workspace and deletes temp dir when run throws", async () => {
  const mock = createMockPaseo({});
  let createdDir = "";

  await assert.rejects(
    () =>
      runInIsolatedStarterWorkspace({
        paseo: mock.paseo,
        preferredProjectId: "prj_existing",
        mainWorkspaceId: "wks_main",
        workspaceId: "wks_panel",
        run: async ({ isolatedCwd }) => {
          createdDir = isolatedCwd;
          throw new Error("agent failed");
        },
      }),
    /agent failed/,
  );

  assert.ok(createdDir.length > 0);
  assert.deepEqual(mock.archivedWorkspaceIds, ["wks_temp_1"]);
  assert.equal(existsSync(createdDir), false);
});

test("runInIsolatedStarterWorkspace returns null without creating temp dir or workspace when no project can be resolved", async () => {
  const mock = createMockPaseo({ workspacesById: {}, projects: [] });
  let tempDirCreated = false;
  let ranCallback = false;

  const result = await runInIsolatedStarterWorkspace({
    paseo: mock.paseo,
    mainWorkspaceId: "wks_unknown",
    workspaceId: "wks_unknown",
    effectiveCwd: "/unregistered/path",
    createTempDir: () => {
      tempDirCreated = true;
      return "/tmp/should-never-be-created";
    },
    run: async () => {
      ranCallback = true;
      return "unexpected";
    },
  });

  assert.equal(result, null);
  assert.equal(tempDirCreated, false);
  assert.equal(ranCallback, false);
  assert.equal(mock.createdWorkspaceInputs.length, 0);
});
