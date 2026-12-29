import { useEffect, useMemo, useState } from 'react'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../src/shared/execution-host/execution-host'
import { getProjectIdentityKey } from '../../../../../src/shared/project/host-setup/project-host-setup-projection'
import { isFolderRepo } from '../../../../../src/shared/repository/repo-kind'
import {
  formatWorkspaceProviderTarget,
  type ApprovedWorkspaceProviderRecipe,
  type WorkspaceProviderTarget
} from '../../../../../src/shared/worktree/creation/workspace-provider-target'
import type { Translate } from '../../../i18n/mobile-i18n'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { relaysToServers } from '../../../worktree/execution-hosts/execution-host-scoped-rpc-client'
import {
  buildNewWorkspaceProjectOptions,
  buildNewWorkspaceProviderRunTargetOptions,
  buildNewWorkspaceRunTargetOptions,
  getNewWorkspaceProviderRunTarget,
  getNewWorkspaceRunTarget,
  getSelectedNewWorkspaceProjectOption
} from '../../source-selection/presentation/new-workspace-project-targets'
import type { MobileWorkspaceRepo } from '../forms/new-worktree-modal-types'
import { worktreeProviderRecipesRead } from '../mobile-workspace-create-operations'
import type { ProviderWorkspaceSubmitContext } from '../provider-workspace-create'

const EMPTY_RECIPES: readonly ApprovedWorkspaceProviderRecipe[] = []

/** Lists approved VM recipes on the paired desktop and merges them into the Run on picker. */
export function useNewWorkspaceProviderRecipes(args: {
  visible: boolean
  disabled: boolean
  desktopClient: RpcClient | null
  hostCapabilities?: readonly string[]
  repos: readonly MobileWorkspaceRepo[]
  selectedRepo: MobileWorkspaceRepo | null
  t: Translate
  hostPlatform: NodeJS.Platform | null
  hostLabelById?: ReadonlyMap<ExecutionHostId, string>
  preferredProjectHostId?: ExecutionHostId | null
}) {
  const {
    visible,
    disabled,
    desktopClient,
    hostCapabilities,
    repos,
    selectedRepo,
    t,
    hostPlatform,
    hostLabelById,
    preferredProjectHostId
  } = args
  const localRepo = useMemo(() => {
    if (!selectedRepo || disabled) {
      return null
    }
    const projectId = getProjectIdentityKey(selectedRepo)
    const isEligibleLocalGit = (repo: MobileWorkspaceRepo): boolean =>
      !isFolderRepo(repo) &&
      !repo.connectionId &&
      getRepoExecutionHostId(repo) === LOCAL_EXECUTION_HOST_ID
    if (isEligibleLocalGit(selectedRepo)) {
      return selectedRepo
    }
    return (
      repos.find((repo) => getProjectIdentityKey(repo) === projectId && isEligibleLocalGit(repo)) ??
      null
    )
  }, [disabled, repos, selectedRepo])

  const canRelay =
    desktopClient !== null &&
    hostCapabilities !== undefined &&
    relaysToServers(desktopClient, hostCapabilities)
  const localRepoId = localRepo?.id ?? null
  const [loaded, setLoaded] = useState<{
    repoId: string
    recipes: readonly ApprovedWorkspaceProviderRecipe[]
  } | null>(null)
  const [selectedTarget, setSelectedTarget] = useState<WorkspaceProviderTarget | null>(null)

  useEffect(() => {
    if (!visible || !canRelay || !desktopClient || !localRepoId) {
      return
    }
    let cancelled = false
    void worktreeProviderRecipesRead
      .request(desktopClient, { repo: `id:${localRepoId}` })
      .then((reply) => {
        if (cancelled) {
          return
        }
        const result = worktreeProviderRecipesRead.interpret(reply)
        setLoaded({
          repoId: localRepoId,
          recipes: result.accepted ? result.value.recipes : EMPTY_RECIPES
        })
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded({ repoId: localRepoId, recipes: EMPTY_RECIPES })
        }
      })
    return () => {
      cancelled = true
    }
  }, [canRelay, desktopClient, localRepoId, visible])

  const recipes =
    visible && canRelay && localRepoId && loaded?.repoId === localRepoId
      ? loaded.recipes
      : EMPTY_RECIPES
  const selectedRecipe = useMemo(() => {
    if (!selectedTarget) {
      return null
    }
    const key = formatWorkspaceProviderTarget(selectedTarget)
    return recipes.find((recipe) => formatWorkspaceProviderTarget(recipe.target) === key) ?? null
  }, [recipes, selectedTarget])

  // Keep the chosen target pinned if its recipe disappears so Create disables instead of falling back to local.
  const missingTarget = selectedTarget !== null && selectedRecipe === null

  const runTargetPickerItems = useMemo(
    () => [
      ...buildNewWorkspaceRunTargetOptions(repos, selectedRepo, t, hostPlatform, hostLabelById),
      ...buildNewWorkspaceProviderRunTargetOptions(canRelay ? localRepo : null, recipes)
    ],
    [canRelay, hostLabelById, hostPlatform, localRepo, recipes, repos, selectedRepo, t]
  )
  const selectedRunTarget = selectedRecipe
    ? getNewWorkspaceProviderRunTarget(selectedRecipe)
    : selectedTarget
      ? {
          hostId: LOCAL_EXECUTION_HOST_ID,
          label: formatWorkspaceProviderTarget(selectedTarget),
          detail: formatWorkspaceProviderTarget(selectedTarget),
          providerTarget: selectedTarget
        }
      : selectedRepo
        ? getNewWorkspaceRunTarget(selectedRepo, t, hostPlatform, hostLabelById)
        : null

  const projectPickerItems = useMemo(
    () => buildNewWorkspaceProjectOptions(repos, preferredProjectHostId, t, hostLabelById),
    [hostLabelById, preferredProjectHostId, repos, t]
  )
  const selectedProject = getSelectedNewWorkspaceProjectOption(projectPickerItems, selectedRepo)
  const submitContext: ProviderWorkspaceSubmitContext | null = selectedRecipe
    ? { desktopClient, hostCapabilities, target: selectedRecipe.target }
    : null
  return {
    selectedTarget,
    selectedRecipe,
    missingTarget,
    submitContext,
    projectPickerItems,
    selectedProject,
    selectedProjectId: selectedProject?.id ?? null,
    runTargetPickerItems,
    selectedRunTarget,
    selectTarget: setSelectedTarget,
    clearTarget: () => setSelectedTarget(null)
  }
}
