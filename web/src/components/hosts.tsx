import { Button, Group, Text } from "@mantine/core";

/** A host agents may reach: an exact name or a leading wildcard. Mirrors the core's check. */
export const SANDBOX_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** One host per line or separated by commas; empty entries are dropped. */
export function parseDomains(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/** Ready-made sets offered next to every host field. */
const HOST_PRESETS: { label: string; hosts: string[] }[] = [
  { label: "GitHub, public pages", hosts: ["github.com", "api.github.com", "raw.githubusercontent.com"] },
  { label: "npm registry", hosts: ["registry.npmjs.org"] },
  // pub.dev: pub's default PUB_HOSTED_URL (dart-lang/site-www, tools/pub/environment-variables.md). storage.googleapis.com:
  // Flutter's default FLUTTER_STORAGE_BASE_URL, where a first `flutter` run gets its tools (flutter/website, community/china).
  { label: "Flutter and Dart", hosts: ["pub.dev", "storage.googleapis.com"] },
];

/** The field's text with `hosts` added at the end, one per line, skipping those already in it. */
function withHosts(text: string, hosts: string[]): string {
  const current = parseDomains(text);
  const missing = hosts.filter((host) => !current.includes(host));
  return [...current, ...missing].join("\n");
}

/**
 * Under a host field: the ready-made sets, each added in one click, and for every `*.` entry whose
 * bare name is not listed, a note that the wildcard does not cover it, with a button to add it.
 */
export function HostHelpers({ text, onChange }: { text: string; onChange: (text: string) => void }) {
  const current = parseDomains(text);
  const bare = current
    .filter((host) => host.startsWith("*.") && SANDBOX_DOMAIN.test(host))
    .map((host) => host.slice(2))
    .filter((host) => !current.includes(host));
  return (
    <>
      <Group gap="xs" mt="xs">
        <Text size="sm">Add a ready-made set:</Text>
        {HOST_PRESETS.map((preset) => (
          <Button
            key={preset.label}
            variant="default"
            size="compact-sm"
            disabled={preset.hosts.every((host) => current.includes(host))}
            onClick={() => onChange(withHosts(text, preset.hosts))}
            title={preset.hosts.join(", ")}
          >
            {preset.label}
          </Button>
        ))}
      </Group>
      {bare.map((host) => (
        <Group key={host} gap="xs" mt="xs">
          <Text size="sm">
            <code>*.{host}</code> covers the names under <code>{host}</code>, not <code>{host}</code> itself.
          </Text>
          <Button variant="default" size="compact-sm" onClick={() => onChange(withHosts(text, [host]))}>
            Add {host} too
          </Button>
        </Group>
      ))}
    </>
  );
}
