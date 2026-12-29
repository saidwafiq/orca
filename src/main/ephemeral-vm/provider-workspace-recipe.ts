import { hashOrcaHookContent } from '../../shared/hashing/orca-hook-content-hash'
import type { Repo } from '../../shared/repository/repo-types'
import { isRepoOnCatalogHost } from '#shared/execution-host/execution-host'
import { getProjectHostSetupForRepo } from '#shared/project/host-setup/project-host-setup-lookup'
import {
  getProjectIdentityKey,
  isRepoKeyedProjectId
} from '#shared/project/host-setup/project-host-setup-projection'
import { isFolderRepo } from '#shared/repository/repo-kind'
import {
  formatWorkspaceProviderTarget,
  type ApprovedWorkspaceProviderRecipe,
  type WorkspaceProviderTarget
} from '#shared/worktree/creation/workspace-provider-target'
import { isOrcaHookContentApproved } from '../../shared/workspace-setup/hooks/orca-hook-trust-entries'
import { getVmRecipeTrustContent } from '../../shared/workspace-setup/hooks/vm-recipe-trust-content'
import type { OrcaVmRecipe } from '../../shared/workspace-setup/orca-yaml-hook-types'
import type { Store } from '../persistence/loading-store/store'
import type { PluginService } from '../plugins/plugin-service'
import { getCommittedStoreTrustedOrcaHooks } from '../runtime/client/mutate-trusted-orca-hooks'
import { InvalidArgumentError } from '../runtime/rpc/core'
import { loadHooksAsync } from '../workspace-hooks/hooks'

export async function resolveProviderWorkspaceRecipe(
  store: Store,
  repo: Repo,
  target: WorkspaceProviderTarget,
  getPluginService: () => Promise<PluginService | null>
) {
  const resolved = await resolveApprovedWorkspaceRecipe(store, repo, target, getPluginService)
  if (!resolved) {
    throw new InvalidArgumentError(
      `No available provider ${formatWorkspaceProviderTarget(target)} for ${repo.displayName}.`
    )
  }
  return resolved
}

export class WorkspaceRecipeApprovalError extends InvalidArgumentError {}

export function isWorkspaceRecipeApproved(store: Store, repoId: string, hash: string): boolean {
  return isOrcaHookContentApproved(
    getCommittedStoreTrustedOrcaHooks(store),
    repoId,
    'vmRecipe',
    hash
  )
}

export async function resolveApprovedWorkspaceRecipe(
  store: Store,
  repo: Repo,
  requested: string | WorkspaceProviderTarget,
  getPluginService: () =>
    | PluginService
    | null
    | undefined
    | Promise<PluginService | null | undefined>
): Promise<{ recipe: OrcaVmRecipe; assertApproval: () => void } | null> {
  const target = typeof requested === 'string' ? null : requested
  const recipeId = typeof requested === 'string' ? requested : requested.id
  const hooks = await loadHooksAsync(repo.path)
  const repoRecipe = hooks?.environmentRecipes?.find((recipe) => recipe.id === recipeId)
  if (repoRecipe) {
    if (target?.kind === 'plugin') {
      throw new InvalidArgumentError(
        `${formatWorkspaceProviderTarget(target)} is shadowed by recipe:${recipeId} in this repository.`
      )
    }
    const hash = hashOrcaHookContent(getVmRecipeTrustContent(hooks))
    const assertApproval = () => {
      if (!isWorkspaceRecipeApproved(store, repo.id, hash)) {
        throw new WorkspaceRecipeApprovalError(
          `Review and approve the current VM recipe in Orca's New workspace dialog before using recipe:${recipeId}.`
        )
      }
    }
    assertApproval()
    return { recipe: repoRecipe, assertApproval }
  }
  if (target?.kind === 'recipe') {
    return null
  }

  const plugins = await getPluginService()
  if (!plugins) {
    return null
  }
  await plugins.whenReady()
  const [{ pluginConsentRevision }, { listLiveApprovedPluginVmRecipes }] = await Promise.all([
    import('../plugins/activation/plugin-enablement'),
    import('../plugins/contributions/plugin-approved-vm-recipes')
  ])
  const registration = listLiveApprovedPluginVmRecipes(plugins).find(
    (entry) => entry.recipe.id === recipeId && (!target || entry.pluginKey === target.pluginKey)
  )
  if (!registration) {
    return null
  }
  const { pluginKey, pluginRevision } = registration
  const consentRevision = pluginConsentRevision(store, pluginKey)
  const recipe = structuredClone(registration.recipe)
  const reviewedContent = JSON.stringify(recipe)
  const assertApproval = () => {
    if (
      pluginConsentRevision(store, pluginKey) !== consentRevision ||
      !listLiveApprovedPluginVmRecipes(plugins).some(
        (entry) =>
          entry.pluginKey === pluginKey &&
          entry.pluginRevision === pluginRevision &&
          entry.recipe.id === recipeId &&
          JSON.stringify(entry.recipe) === reviewedContent
      )
    ) {
      throw new WorkspaceRecipeApprovalError(
        `Plugin ${pluginKey} no longer has the approved VM recipe ${recipeId}. Review the plugin before retrying.`
      )
    }
  }
  return { recipe, assertApproval }
}

export function resolveProviderEligibleProjectId(
  store: Store,
  repo: Repo
): { ok: true; projectId: string } | { ok: false; reason: 'not-local-git' | 'no-network-remote' } {
  if (isFolderRepo(repo) || !isRepoOnCatalogHost(repo)) {
    return { ok: false, reason: 'not-local-git' }
  }
  const identity = getProjectIdentityKey(repo)
  const projectId = identity.startsWith('github:')
    ? identity
    : getProjectHostSetupForRepo(store.getProjectHostSetups(), repo).projectId
  if (!projectId || isRepoKeyedProjectId(projectId)) {
    return { ok: false, reason: 'no-network-remote' }
  }
  return { ok: true, projectId }
}

export async function listApprovedWorkspaceRecipes(
  store: Store,
  repo: Repo,
  getPluginService: () =>
    | PluginService
    | null
    | undefined
    | Promise<PluginService | null | undefined>
): Promise<ApprovedWorkspaceProviderRecipe[]> {
  if (!resolveProviderEligibleProjectId(store, repo).ok) {
    return []
  }
  const hooks = await loadHooksAsync(repo.path)
  const repoRecipes = hooks?.environmentRecipes ?? []
  const shadowedIds = new Set(repoRecipes.map((recipe) => recipe.id))
  const out: ApprovedWorkspaceProviderRecipe[] = []
  if (repoRecipes.length > 0 && hooks) {
    const hash = hashOrcaHookContent(getVmRecipeTrustContent(hooks))
    if (isWorkspaceRecipeApproved(store, repo.id, hash)) {
      for (const recipe of repoRecipes) {
        out.push({
          target: { kind: 'recipe', id: recipe.id },
          name: recipe.name,
          ...(recipe.description ? { description: recipe.description } : {}),
          checkoutMode: recipe.checkoutMode ?? 'orca-worktree'
        })
      }
    }
  }
  const plugins = await getPluginService()
  if (plugins) {
    await plugins.whenReady()
    const { listLiveApprovedPluginVmRecipes } =
      await import('../plugins/contributions/plugin-approved-vm-recipes')
    for (const entry of listLiveApprovedPluginVmRecipes(plugins)) {
      if (shadowedIds.has(entry.recipe.id)) {
        continue
      }
      out.push({
        target: { kind: 'plugin', pluginKey: entry.pluginKey, id: entry.recipe.id },
        name: entry.recipe.name,
        ...(entry.recipe.description ? { description: entry.recipe.description } : {}),
        checkoutMode: entry.recipe.checkoutMode ?? 'orca-worktree'
      })
    }
  }
  return out
}
