import { Cloud, Monitor, Server } from 'lucide-react-native'
import { isRemoteExecutionHostId } from '../../../../src/shared/execution-host/execution-host'
import { useMobileColors } from '../../theme/use-mobile-color-scheme'

/** The desktop's own machine is a monitor, a provider recipe a cloud, any other host a server. */
export function HostKindIcon({
  hostId,
  isProviderVm,
  size
}: {
  hostId: string | undefined
  isProviderVm?: boolean
  size: number
}) {
  const colors = useMobileColors()
  // An absent id reads as local: an older host's row may omit it (its label pass fills it in).
  const Icon = isProviderVm ? Cloud : isRemoteExecutionHostId(hostId) ? Server : Monitor
  return <Icon size={size} color={colors.textMuted} />
}
