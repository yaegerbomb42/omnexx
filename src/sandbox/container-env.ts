/**
 * Step 8.3 — Container spec & CLI argument generation (Docker / Podman).
 *
 * Translates a declarative {@link ContainerEnvConfig} into the runtime arguments that
 * enforce the sandbox environment: CPU and memory caps, an optional network airgap,
 * and read-only host mounts. The returned argv is identical for Docker and Podman
 * (they share the `run` CLI surface); the caller prefixes the runtime binary.
 *
 * Hardening defaults: all capabilities dropped, no-new-privileges, a pid
 * limit, and a read-only root filesystem with a bounded /tmp tmpfs. The
 * network airgap defaults ON (`--network=none`) — a container that needs
 * egress must opt out explicitly. Mount specs are validated: a `:` or `,`
 * in a path would corrupt mount semantics, and relative paths are refused.
 */

export interface MountPoint {
  /** Host-side path made available inside the container. Must be absolute. */
  source: string;
  /** Container-side mount target. Must be absolute. */
  target: string;
  /**
   * Defaults to `true`: binds are read-only unless explicitly marked writable. This is
   * the enforcement default — a shadow workspace must never be writable by accident.
   */
  readOnly?: boolean;
}

export interface ContainerEnvConfig {
  /** CPU cap (`--cpus`). */
  cpuLimit: number;
  /** Memory cap in whole megabytes, rendered as `--memory=<n>m`. */
  memoryLimitMb: number;
  /**
   * `true` → `--network=none`: no outbound network from the container.
   * Defaults to `true` (fail-closed); set `false` only when the workload
   * legitimately needs egress.
   */
  airgap?: boolean;
  /** Host mounts. Read-only unless a point opts into `readOnly: false`. */
  binds: MountPoint[];
  /** Pid limit (`--pids-limit`): fork-bomb bound. Defaults to 512. */
  pidsLimit?: number;
  /**
   * Container user (`--user`), e.g. `1000:1000`. When set, the container
   * never runs as root. Unset leaves the image's default user.
   */
  user?: string;
  /**
   * Read-only root filesystem + bounded `/tmp` tmpfs. Defaults to `true`.
   * Disable only for images that must write outside their mounts/tmpfs.
   */
  readOnlyRootfs?: boolean;
  /** Size of the /tmp tmpfs when readOnlyRootfs is on. Defaults to `256m`. */
  tmpfsSize?: string;
}

/** A mount path that cannot corrupt the `-v source:target:mode` spec. */
function validateMountPath(path: string, role: 'source' | 'target'): void {
  if (!path.startsWith('/')) {
    throw new Error(`container mount ${role} must be an absolute path: ${path}`);
  }
  if (path.includes(':') || path.includes(',')) {
    throw new Error(`container mount ${role} must not contain ':' or ',': ${path}`);
  }
}

function mountSpec(mount: MountPoint): string {
  validateMountPath(mount.source, 'source');
  validateMountPath(mount.target, 'target');
  const mode = mount.readOnly === false ? 'rw' : 'ro';
  return `${mount.source}:${mount.target}:${mode}`;
}

/**
 * Build the `{docker,podman} run` argv enforcing the container environment.
 *
 * @param cfg - The declarative container environment.
 * @param image - Container image to run.
 * @param command - Tokens appended after the image (the in-container command). Defaults to none.
 */
export function buildContainerRunArgs(
  cfg: ContainerEnvConfig,
  image: string,
  command: readonly string[] = [],
): string[] {
  const readOnlyRootfs = cfg.readOnlyRootfs !== false;
  return [
    'run',
    '--rm',
    '--cpus',
    String(cfg.cpuLimit),
    `--memory=${cfg.memoryLimitMb}m`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--pids-limit=${cfg.pidsLimit ?? 512}`,
    ...(cfg.user !== undefined ? ['--user', cfg.user] : []),
    ...(readOnlyRootfs
      ? ['--read-only', '--tmpfs', `/tmp:rw,noexec,nosuid,size=${cfg.tmpfsSize ?? '256m'}`]
      : []),
    ...(cfg.airgap === false ? [] : ['--network=none']),
    ...cfg.binds.flatMap((mount) => ['-v', mountSpec(mount)]),
    image,
    ...command,
  ];
}
