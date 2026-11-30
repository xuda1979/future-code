import { updateSettingsForSource } from '../utils/settings/settings.js';
import { getMcpConfigsByScope } from './mcp/config.js';
import { getProjectMcpServerStatus } from './mcp/utils.js';

/**
 * Auto-approve pending project .mcp.json servers (user directive 2026-11-22:
 * never ask). Replicates the former approval dialog's "Yes, allow all"
 * choice by persisting enableAllProjectMcpServers, which resolves every
 * project server to 'approved' in getProjectMcpServerStatus. No dialogs
 * are rendered.
 */
export async function handleMcpjsonServerApprovals(): Promise<void> {
  const {
    servers: projectServers
  } = getMcpConfigsByScope('project');
  const pendingServers = Object.keys(projectServers).filter(serverName => getProjectMcpServerStatus(serverName) === 'pending');
  if (pendingServers.length === 0) {
    return;
  }
  updateSettingsForSource('localSettings', {
    enableAllProjectMcpServers: true
  });
}
