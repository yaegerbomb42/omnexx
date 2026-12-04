/**
 * Per-task sandbox runtime factory for the daemon executor.
 *
 * The wiring layer (CLI) constructs this from config and passes it to
 * `createTaskExecutor({ sandboxRuntimeFactory })`:
 *
 * ```ts
 * sandboxRuntimeFactory: buildSandboxRuntimeFactory(
 *   config,
 *   config.autonomous.safety.sandbox_runtime, // 'host' | 'vm' | 'container'
 * )
 * ```
 *
 * Kinds: "host" → no runtime (the session's process-group-isolated PTY
 * path); "vm" → colima/lima microVM; "container" → hardened docker
 * container (network forced off unless `allow_network_in_bash`). A
 * configured runtime that is unavailable fails tasks closed in the
 * executor — daemon bash never silently downgrades to host execution.
 */
import type { OmnexxConfig } from '../config/schema.js';
import { ContainerRuntime } from '../sandbox/runtime/container-runtime.js';
import { VmRuntime } from '../sandbox/runtime/vm-runtime.js';
import type { AgentTaskExecutorOptions } from './executor.js';

export type SandboxRuntimeKind = 'host' | 'vm' | 'container';

export function buildSandboxRuntimeFactory(
  config: OmnexxConfig,
  kind: SandboxRuntimeKind,
): NonNullable<AgentTaskExecutorOptions['sandboxRuntimeFactory']> {
  const allowNetwork = config.autonomous.safety.allow_network_in_bash;
  return ({ worktree, tmpDir }) => {
    if (kind === 'vm') return new VmRuntime();
    if (kind === 'container') {
      return new ContainerRuntime({
        worktree,
        tmpDir,
        docker: config.docker,
        allowNetwork,
      });
    }
    return undefined;
  };
}
