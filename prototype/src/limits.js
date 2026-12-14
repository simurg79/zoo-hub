// Print the Dev Tunnels per-user limits and current consumption for the signed-in (az CLI) identity.
import { managementClient, log } from './common.js';
const client = managementClient();
const limits = await client.listUserLimits();
for (const l of limits || []) {
  log('limits', `${l.name}: current=${l.current} limit=${l.limit ?? '-'} period=${l.periodSeconds ?? '-'}s reset=${l.resetTime ? new Date(l.resetTime * 1000).toISOString() : '-'}`);
}
if (!limits?.length) log('limits', 'no limits returned');
