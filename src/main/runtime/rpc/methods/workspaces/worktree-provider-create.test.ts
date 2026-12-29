import { expect, it, vi } from 'vitest'
import { WorktreeCreateIdempotencyLedger } from '../../../workspaces/creation/worktree-create-idempotency'
import type { RpcContext } from '../../core'
import type { DeviceEntry } from '../../server/pairing/device-entry'
import { callerScopeOf } from '../../server/pairing/device-principal'
import {
  createProviderWorktreeFromRpc,
  listProviderRecipesFromRpc
} from './worktree-provider-create'

it('aborts a hung provider and replays its deadline outcome without creating again', async () => {
  vi.useFakeTimers()
  const ledger = new WorktreeCreateIdempotencyLedger()
  try {
    const create = vi.fn((_repo, _params, _signal: AbortSignal) => new Promise<never>(() => {}))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this RPC only reads the local caller and the two runtime methods below.
    const context = {
      caller: { kind: 'local-cli' },
      runtime: {
        dedupeWorktreeCreate: ledger.run.bind(ledger),
        createManagedProviderWorkspace: create
      }
    } as unknown as RpcContext
    const target = { kind: 'recipe', id: 'guest' } as const
    const params = { name: 'guest', repo: 'id:repo', target, clientMutationId: 'original' }
    const caller = new AbortController()
    let disconnected: unknown
    void createProviderWorktreeFromRpc(params, target, { ...context, signal: caller.signal }).catch(
      (error: unknown) => {
        disconnected = error
      }
    )
    const replay = createProviderWorktreeFromRpc(
      { ...params, clientMutationReplayOnly: true },
      target,
      context
    ).catch((error: unknown) => error)
    caller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(disconnected).toMatchObject({ name: 'AbortError' })
    expect(create.mock.calls[0]?.[2]?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(49 * 60 * 60_000)
    const outcome = await replay
    expect(outcome).toMatchObject({
      code: 'host_create_failed',
      data: { requestId: 'original', worktreeCreateOutcome: 'unknown' }
    })
    expect(create.mock.calls[0]?.[2]?.aborted).toBe(true)
    await expect(
      createProviderWorktreeFromRpc({ ...params, clientMutationReplayOnly: true }, target, context)
    ).rejects.toBe(outcome)
    expect(create).toHaveBeenCalledTimes(1)
  } finally {
    ledger.dispose()
    vi.useRealTimers()
  }
})

it('allows a directly paired phone and rejects delegated phones, runtime-paired, bots, agents, and plugins', async () => {
  const create = vi.fn(async () => ({ worktree: { id: 'wt-1' } }))
  const list = vi.fn(async () => [
    {
      target: { kind: 'recipe' as const, id: 'cloud' },
      name: 'Cloud VM',
      checkoutMode: 'provisioned-root' as const
    }
  ])
  const ledger = new WorktreeCreateIdempotencyLedger()
  const baseRuntime = {
    dedupeWorktreeCreate: ledger.run.bind(ledger),
    createManagedProviderWorkspace: create,
    listManagedProviderRecipes: list
  }
  const target = { kind: 'recipe', id: 'cloud' } as const
  const params = { name: 'cloud-wt', repo: 'id:repo', target, clientMutationId: 'mut-1' }
  const makeDevice = (overrides: Partial<DeviceEntry>): DeviceEntry =>
    ({
      deviceId: 'dev-1',
      name: 'Device',
      scope: 'mobile',
      createdAt: 0,
      ...overrides
    }) as DeviceEntry

  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests caller gating with real callerScopeOf().
    const phoneCtx = {
      caller: { kind: 'paired-device', deviceId: 'phone-1' },
      pairedDeviceId: 'phone-1',
      callerScope: callerScopeOf(makeDevice({ deviceId: 'phone-1', scope: 'mobile' })),
      runtime: baseRuntime
    } as unknown as RpcContext
    const listed = await listProviderRecipesFromRpc({ repo: 'id:repo' }, phoneCtx)
    expect(listed.recipes).toHaveLength(1)
    await createProviderWorktreeFromRpc(params, target, phoneCtx)
    expect(create).toHaveBeenCalledTimes(1)

    const rejectedContexts = [
      {
        caller: { kind: 'paired-device', deviceId: 'phone-delegated' },
        pairedDeviceId: 'phone-delegated',
        callerScope: callerScopeOf(
          makeDevice({ deviceId: 'phone-delegated', scope: 'mobile', parentDeviceId: 'phone-1' })
        )
      },
      {
        caller: { kind: 'paired-device', deviceId: 'runtime-1' },
        pairedDeviceId: 'runtime-1',
        callerScope: callerScopeOf(makeDevice({ deviceId: 'runtime-1', scope: 'runtime' }))
      },
      {
        caller: { kind: 'paired-device', deviceId: 'cli-1', agent: true },
        pairedDeviceId: 'cli-1',
        callerScope: callerScopeOf(makeDevice({ deviceId: 'cli-1', scope: 'mobile' }))
      },
      {
        caller: { kind: 'paired-device', deviceId: 'phone-1' },
        pairedDeviceId: 'phone-1',
        callerScope: callerScopeOf(makeDevice({ deviceId: 'phone-1', scope: 'mobile' })),
        orchestrationCaller: { kind: 'worker' }
      },
      {
        caller: { kind: 'paired-device', deviceId: 'phone-1' },
        pairedDeviceId: 'phone-1',
        callerScope: { kind: 'bot-share' }
      },
      { caller: { kind: 'local-cli' }, plugin: { key: 'third-party' } }
    ]
    for (const bad of rejectedContexts) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests caller gating only.
      const ctx = { ...bad, runtime: baseRuntime } as unknown as RpcContext
      await expect(listProviderRecipesFromRpc({ repo: 'id:repo' }, ctx)).rejects.toThrow(
        /Only the local desktop CLI or a directly paired phone/
      )
      await expect(createProviderWorktreeFromRpc(params, target, ctx)).rejects.toThrow(
        /Only the local desktop CLI or a directly paired phone/
      )
    }
  } finally {
    ledger.dispose()
  }
})
