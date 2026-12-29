// SSH clone/setup/startup can exceed the generic mobile timeout; match desktop’s ten-minute create budget.
export const WORKTREE_CREATE_TIMEOUT_MS = 10 * 60_000

// VM recipe creation can boot and provision a fresh cloud host; allow 30 minutes like recipe removal.
export const PROVIDER_WORKTREE_CREATE_TIMEOUT_MS = 30 * 60_000
