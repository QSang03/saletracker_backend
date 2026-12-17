import { isIP } from 'node:net';

export interface RegisteredNuc {
  department: string;
  healthHost: string;
}

function isPrivateIpv4(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function groupDepartmentsByNuc(
  departments: ReadonlyArray<{ name: string; server_ip: string | null }>,
): Map<string, RegisteredNuc> {
  const namesByHost = new Map<string, Set<string>>();
  for (const { name, server_ip } of departments) {
    const host = server_ip?.trim();
    if (!host || !isPrivateIpv4(host)) continue;
    const names = namesByHost.get(host) ?? new Set<string>();
    names.add(name);
    namesByHost.set(host, names);
  }

  const machines = new Map<string, RegisteredNuc>();
  for (const [healthHost, names] of namesByHost) {
    // Keep the same ID as the previous manually configured LAN roster.
    const suffix = healthHost.startsWith('192.168.117.')
      ? healthHost.slice(healthHost.lastIndexOf('.') + 1)
      : healthHost.replaceAll('.', '-');
    const id = `nuc-${suffix}`;
    machines.set(id, { department: [...names].join(', '), healthHost });
  }
  return machines;
}
