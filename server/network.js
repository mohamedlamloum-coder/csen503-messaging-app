/**
 * Network/link-layer helpers: which IPv4 addresses can phones use to reach us?
 * Used for the start-up banner and the "scan to join" QR code on the dashboard.
 */
import { networkInterfaces } from 'node:os';

// Virtual adapters (Hyper-V, WSL, VirtualBox, VMware, Docker) are not reachable from phones.
const VIRTUAL = /vEthernet|WSL|VirtualBox|VMware|Docker|Hyper-V|Loopback|vboxnet|vmnet|br-|docker/i;

/** Non-internal IPv4 addresses, real Wi-Fi/Ethernet adapters first. */
export function lanAddresses() {
  return Object.entries(networkInterfaces())
    .flatMap(([name, list]) => (list ?? []).map((a) => ({ name, address: a.address, family: a.family, internal: a.internal })))
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .map((a) => ({ name: a.name, address: a.address, virtual: VIRTUAL.test(a.name) }))
    .sort((a, b) => a.virtual - b.virtual);
}
