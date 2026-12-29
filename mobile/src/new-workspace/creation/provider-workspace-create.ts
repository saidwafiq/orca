import type { TuiAgent } from '../../../../src/shared/agent-launch/catalog/tui-agent'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../src/shared/execution-host/execution-host'
import type { SetupDecision as WorkspaceCreateSetupDecision } from '../../../../src/shared/worktree/create-types'
import type { WorkspaceProviderTarget } from '../../../../src/shared/worktree/creation/workspace-provider-target'
import { errorMessage } from '../../../../src/shared/errors/error-message'
import { translate } from '../../i18n/mobile-i18n'
import type { AgentLaunchSupport } from '../../session/agent-launch/agent-launch-request'
import {
  AGENT_LAUNCH_UPDATE_REQUIRED_MESSAGE,
  launchAgentInExistingWorkspace
} from '../../session/agent-launch/mobile-existing-agent-launch'
import {
  relaysToServers,
  scopeRpcClientToExecutionHost
} from '../../worktree/execution-hosts/execution-host-scoped-rpc-client'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { isRpcDeliveryUnknown } from '../../transport/rpc/rpc-delivery-ambiguity'
import type { MobileComposerCreateSelection } from '../source-selection/mobile-composer-source-types'
import { createBlankWorkspace } from './blank-workspace-create'
import {
  worktreeCreateCapabilityRead,
  worktreeCreateRun
} from './mobile-workspace-create-operations'
import {
  sendReplayingAmbiguousDelivery,
  type AmbiguousDeliveryReplay
} from './replay-on-ambiguous-delivery'
import { uncertainCreateMessage } from './runtime/new-workspace-create-copy'
import { createWorkspaceFromComposerSource } from './source-workspace-create'
import { normalizeWorkspaceAgent } from './workspace-agent-selection'
import type { RepoChoices, WorkspaceCreateParams } from './workspace-create-params'
import { PROVIDER_WORKTREE_CREATE_TIMEOUT_MS } from './workspace-create-timeout'
import type { WorktreeCreateIdempotencyProbe } from './worktree-create-idempotency-policy'
import type { WorktreeCreateParent, WorktreeCreateResult } from './worktree-create-retry'

function defaultProviderMutationId(): string {
  return `mobile-provider-create:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`
}

export type ProviderWorkspaceSubmitContext = {
  desktopClient: RpcClient | null
  hostCapabilities?: readonly string[]
  target: WorkspaceProviderTarget
}

export function dispatchWorkspaceCreate(args: {
  providerTarget: ProviderWorkspaceSubmitContext | null
  common: {
    client: RpcClient
    setupDecision: WorkspaceCreateSetupDecision
    approvedSetupHash?: string
    worktreeCreateIdempotency: WorktreeCreateIdempotencyProbe
    agentLaunchSupported: Promise<AgentLaunchSupport | false>
    repoChoices?: RepoChoices
    parent?: WorktreeCreateParent
  }
  hostId?: string
  repoId: string
  baseName: string
  trimmedName: string
  selection: MobileComposerCreateSelection | null | undefined
  selectedAgentId: string
  createdWithAgentId?: TuiAgent
  note?: string
  nameIsAutoManaged: boolean
  getBranchIntentSupport: (intent: 'open-existing-v2' | 'create-new') => Promise<boolean>
}): Promise<WorktreeCreateResult> {
  if (args.providerTarget) {
    return createProviderWorkspaceFromMobile({
      desktopClient: args.providerTarget.desktopClient ?? args.common.client,
      hostCapabilities: args.providerTarget.hostCapabilities,
      repoId: args.repoId,
      target: args.providerTarget.target,
      name: args.baseName,
      createdWithAgentId: args.createdWithAgentId,
      worktreeCreateIdempotency: args.common.worktreeCreateIdempotency
    })
  }
  if (args.selection) {
    return createWorkspaceFromComposerSource({
      ...args.common,
      hostId: args.hostId,
      selection: args.selection,
      targetRepoId: args.repoId,
      agent: { choice: normalizeWorkspaceAgent(args.selectedAgentId) ?? 'blank' },
      workspaceName: args.trimmedName || undefined,
      note: args.note,
      nameIsAutoManaged: args.nameIsAutoManaged,
      branchIntentSupported: args.getBranchIntentSupport(
        args.selection.kind === 'branch' && args.selection.reuse ? 'open-existing-v2' : 'create-new'
      )
    })
  }
  return createBlankWorkspace({
    ...args.common,
    repoId: args.repoId,
    baseName: args.baseName,
    nameWasGenerated: !args.trimmedName,
    createdWithAgentId: args.createdWithAgentId,
    comment: args.note
  })
}

async function launchAgentOnProvisionedHost(args: {
  desktopClient: RpcClient
  executionHost: ExecutionHostId
  worktreeId: string
  agent: TuiAgent
}): Promise<string | null> {
  const remoteClient = scopeRpcClientToExecutionHost(args.desktopClient, args.executionHost)
  const statusReply = await worktreeCreateCapabilityRead.request(remoteClient)
  const status = worktreeCreateCapabilityRead.interpret(statusReply)
  if (!status.accepted) {
    return statusReply.ok ? AGENT_LAUNCH_UPDATE_REQUIRED_MESSAGE : statusReply.error.message
  }
  const outcome = await launchAgentInExistingWorkspace({
    client: remoteClient,
    hostCapabilities: status.value.capabilities,
    worktreeId: args.worktreeId,
    agent: args.agent
  })
  if (outcome.kind === 'launched') {
    return null
  }
  if (outcome.kind === 'unsupported') {
    return AGENT_LAUNCH_UPDATE_REQUIRED_MESSAGE
  }
  return outcome.message
}

export async function createProviderWorkspaceFromMobile(args: {
  desktopClient: RpcClient
  hostCapabilities?: readonly string[]
  repoId: string
  target: WorkspaceProviderTarget
  name: string
  createdWithAgentId?: TuiAgent
  worktreeCreateIdempotency: WorktreeCreateIdempotencyProbe
}): Promise<WorktreeCreateResult & { executionHost?: ExecutionHostId }> {
  const idempotency = await args.worktreeCreateIdempotency
  // Refuse without replayOnly: a lost reply during VM provisioning could otherwise spawn a second billable VM.
  if (!idempotency || !idempotency.replayOnly) {
    return {
      error: translate('tasks.worktreeCreateRetry.createFailed', 'Failed to create workspace')
    }
  }
  const mutationId = defaultProviderMutationId()
  const baseParams: WorkspaceCreateParams = {
    repo: `id:${args.repoId}`,
    target: args.target,
    name: args.name,
    ...(args.createdWithAgentId ? { createdWithAgent: args.createdWithAgentId } : {}),
    clientMutationId: mutationId
  }
  const replay: AmbiguousDeliveryReplay = { kind: 'durable' }
  let sent: { response: Awaited<ReturnType<typeof worktreeCreateRun.request>>; replayed: boolean }
  try {
    sent = await sendReplayingAmbiguousDelivery(
      args.desktopClient,
      ({ replayOnly }) =>
        worktreeCreateRun.request(
          args.desktopClient,
          replayOnly ? { ...baseParams, clientMutationReplayOnly: true } : baseParams,
          { timeoutMs: PROVIDER_WORKTREE_CREATE_TIMEOUT_MS }
        ),
      replay
    )
  } catch (error) {
    if (isRpcDeliveryUnknown(error)) {
      return {
        error: uncertainCreateMessage(false),
        replayed: true,
        outcomeUnknown: true
      }
    }
    throw error
  }
  let created: ReturnType<typeof worktreeCreateRun.interpret>
  try {
    created = worktreeCreateRun.interpret(sent.response)
  } catch (error) {
    const errorCode = sent.response.ok ? undefined : sent.response.error?.code
    const preserveFailure = errorCode === 'host_create_failed'
    return {
      error: errorMessage(error),
      ...(sent.replayed && !preserveFailure ? { replayed: true as const } : {})
    }
  }
  const worktreeId = created.worktree.id
  if (!worktreeId) {
    return {
      error: translate('tasks.worktreeCreateRetry.createFailed', 'Failed to create workspace')
    }
  }
  const parsedHost = created.host?.id ? parseExecutionHostId(created.host.id) : null
  const executionHost = parsedHost?.kind === 'runtime' ? parsedHost.id : undefined
  const warnings = [
    ...(typeof created.warning === 'string' && created.warning.trim()
      ? [created.warning.trim()]
      : []),
    ...(created.hostWarnings ?? [])
  ]

  // Launch the selected agent on the newly provisioned VM host without losing the workspace on error.
  if (
    args.createdWithAgentId &&
    executionHost &&
    args.hostCapabilities &&
    relaysToServers(args.desktopClient, args.hostCapabilities)
  ) {
    try {
      const launchWarning = await launchAgentOnProvisionedHost({
        desktopClient: args.desktopClient,
        executionHost,
        worktreeId,
        agent: args.createdWithAgentId
      })
      if (launchWarning) {
        warnings.push(launchWarning)
      }
    } catch (error) {
      warnings.push(errorMessage(error))
    }
  }

  return {
    worktreeId,
    name: created.worktree.displayName || args.name,
    ...(executionHost ? { executionHost } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {})
  }
}
