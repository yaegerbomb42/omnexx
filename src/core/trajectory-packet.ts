import type { GateConfig, OmnexxConfig } from '../config/schema.js';
import { knownWindow } from '../providers/context-windows.js';
import { resolveModel, type ResolvedModel } from '../providers/pricing.js';
import type { PlanNode } from './plan.js';
import type {
  MicroTaskPacket,
  TrajectoryState,
  TrajectoryToggles,
} from './trajectory-router.js';

/** The fixed tool set a micro segment may use (specs priced into the packet estimate). */
export const MICRO_TOOL_NAMES = [
  'read',
  'str_replace',
  'write_file',
  'bash',
  'search',
  'outline',
] as const;

/** Target files one packet may carry; more than this is planner work. */
export const MICRO_MAX_TARGET_FILES = 4;

/** Smallest context window a micro model may have (the segment budget is 8k by default). */
export const MICRO_MIN_CONTEXT = 16_000;

/**
 * System prompt + pinned header + the six micro tool specs, priced into every
 * packet estimate so the router's 8k ceiling compares like with like. The loop
 * re-prices the real request before sending and shrinks slices to fit.
 */
export const MICRO_PACKET_ALLOWANCE_TOKENS = 1_750;

/** The [trajectory] toggles as the loop interprets them (config-facing values). */
export interface TrajectoryLoopToggles {
  mode: 'auto' | 'planner' | 'micro';
  priority: 'speed' | 'quality' | 'cost';
  context: 'pinned' | 'full';
  verify: 'every-turn' | 'end-only' | 'off';
  autonomy: 'full' | 'checkpoint';
}

export function togglesFromConfig(cfg: OmnexxConfig['trajectory']): TrajectoryLoopToggles {
  return {
    mode: cfg.mode ?? 'auto',
    // The table's priority toggle speaks the router vocabulary (fast/deep);
    // the loop's is speed/quality/cost. deep maps to quality, fast to speed.
    priority: cfg.priority === 'deep' ? 'quality' : 'speed',
    context: cfg.micro_context,
    verify: cfg.micro_verify,
    autonomy: cfg.micro_autonomy,
  };
}

/**
 * Map config toggles onto the router's toggle vocabulary. The router routes on
 * mode (and context for its planner budget); verify/autonomy/priority steer the
 * loop's segment execution, so their router values are the closest equivalents.
 */
export function routerToggles(t: TrajectoryLoopToggles): TrajectoryToggles {
  return {
    mode: t.mode,
    priority: t.priority === 'quality' ? 'deep' : 'fast',
    context: t.context === 'full' ? 'full' : 'tight',
    verify: t.verify === 'end-only' ? 'strict' : 'affected',
    autonomy: t.autonomy === 'checkpoint' ? 'interactive' : 'daemon',
  };
}

/** Test files a micro segment may edit alongside its targets without a scope violation. */
export function isTestPath(path: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|specs?|fixtures?)\//i.test(path) ||
    /\.(test|spec)\.[a-z]+$/i.test(path) ||
    /_test\.[a-z]+$/i.test(path) ||
    /Test\.[a-z]+$/.test(path)
  );
}

const PATH_TOKEN = /(?:^|[\s('"`<>])((?:[\w@.-]+\/)+[\w@.-]+\.[a-zA-Z]{1,6})(?::\d+(?::\d+)?)?/g;

/**
 * Repo-relative file paths mentioned in evidence text (gate failures, stack
 * traces, rejection notes), in first-seen order. Bare filenames without a
 * directory are ignored: they match prose too often to trust as targets.
 */
export function extractEvidencePaths(texts: readonly string[]): string[] {
  const out: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(PATH_TOKEN)) {
      const p = (m[1] ?? '').replace(/^\.\//, '');
      if (p && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

export interface PacketFileInfo {
  exists: boolean;
  bytes: number;
}

export interface PacketInput {
  task: PlanNode;
  cycle: number;
  /** Files the previous cycle changed (persisted at record time). */
  previousChangedFiles: readonly string[];
  /** Extra candidate paths (e.g. files in a re-applied amend patch). */
  extraPaths?: readonly string[];
  gates: readonly GateConfig[];
  /** Existence + size per candidate path, precomputed by the caller. */
  fileInfo: (path: string) => PacketFileInfo | undefined;
}

/** Existing target files from candidates, deduped and capped, with their total size. */
function selectTargets(
  candidates: readonly string[],
  fileInfo: (path: string) => PacketFileInfo | undefined,
): { targets: string[]; bytes: number } {
  const targets: string[] = [];
  let bytes = 0;
  for (const p of candidates) {
    if (targets.includes(p)) continue;
    const info = fileInfo(p);
    if (!info?.exists) continue;
    targets.push(p);
    bytes += info.bytes;
    if (targets.length >= MICRO_MAX_TARGET_FILES) break;
  }
  return { targets, bytes };
}

/**
 * Derive this cycle's micro-task packet, or undefined when the planner should
 * handle the task: ladder-escalated tasks stay with the planner, and a packet
 * needs at least one target file that exists on disk. Targets are the previous
 * cycle's changed files plus paths named in the task's evidence, capped.
 */
export function deriveMicroPacket(i: PacketInput): MicroTaskPacket | undefined {
  if (i.task.escalated) return undefined;
  const candidates = [
    ...i.previousChangedFiles,
    ...(i.extraPaths ?? []),
    ...extractEvidencePaths([...i.task.evidence, i.task.lastRejection ?? '']),
  ];
  const { targets, bytes } = selectTargets(candidates, i.fileInfo);
  if (!targets.length) return undefined;
  const intent = i.task.lastRejection
    ? `${i.task.title} — fix the rejection: ${i.task.lastRejection}`.slice(0, 240)
    : i.task.title;
  const verifyCommand =
    i.task.checks[0] ?? i.gates.find((g) => g.kind === 'command' && g.run)?.run;
  return {
    id: `${i.task.id}@c${i.cycle}`,
    targetFiles: targets,
    intent,
    ...(verifyCommand ? { verifyCommand } : {}),
    estimatedTokens: MICRO_PACKET_ALLOWANCE_TOKENS + Math.ceil(bytes / 4),
  };
}

export interface TrajectoryStateInput {
  goalText: string;
  task: PlanNode;
  packet: MicroTaskPacket | undefined;
  previousChangedFiles: readonly string[];
  pendingVerdict: 'accept' | 'reject' | undefined;
  consecutiveMicroFailures: number;
}

/** The router's view of this cycle: goal, phase, verify status, failure counter, packet. */
export function buildTrajectoryState(i: TrajectoryStateInput): TrajectoryState {
  const goal =
    i.goalText
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean)
      ?.slice(0, 200) ?? i.task.title;
  return {
    goal,
    phase: i.packet ? 'execute' : 'plan',
    filesTouched: [...i.previousChangedFiles],
    ...(i.task.lastRejection ? { lastError: i.task.lastRejection.slice(0, 240) } : {}),
    verifyStatus:
      i.pendingVerdict === 'accept'
        ? 'passed'
        : i.pendingVerdict === 'reject'
          ? 'failed'
          : 'pending',
    consecutiveMicroFailures: i.consecutiveMicroFailures,
    ...(i.packet ? { activePacket: i.packet } : {}),
  };
}

export interface ChatPacketInput {
  /** Packet id, unique per chat message (a new message is a new task). */
  id: string;
  /** The user's message: the micro task's intent. */
  intent: string;
  /** Candidate target paths: paths the message names, then recently edited files. */
  candidatePaths: readonly string[];
  gates: readonly GateConfig[];
  fileInfo: (path: string) => PacketFileInfo | undefined;
}

/**
 * A chat message's micro-task packet, or undefined when the planner should take
 * the message: chat has no task list, so targets come from the paths the
 * message names plus the files recent messages edited. The verify command is
 * the first command gate, as in the cycle derivation.
 */
export function deriveChatMicroPacket(i: ChatPacketInput): MicroTaskPacket | undefined {
  const { targets, bytes } = selectTargets(i.candidatePaths, i.fileInfo);
  if (!targets.length) return undefined;
  const verifyCommand = i.gates.find((g) => g.kind === 'command' && g.run)?.run;
  return {
    id: i.id,
    targetFiles: targets,
    intent: i.intent.replace(/\s+/g, ' ').trim().slice(0, 240),
    ...(verifyCommand ? { verifyCommand } : {}),
    estimatedTokens: MICRO_PACKET_ALLOWANCE_TOKENS + Math.ceil(bytes / 4),
  };
}

export interface ChatTrajectoryStateInput {
  intent: string;
  packet: MicroTaskPacket | undefined;
  /** Files recent chat messages edited (the packet's fallback targets). */
  filesTouched: readonly string[];
  consecutiveMicroFailures: number;
}

/** The router's view of one chat message: the ask as goal, the packet if one derived. */
export function buildChatTrajectoryState(i: ChatTrajectoryStateInput): TrajectoryState {
  const goal =
    i.intent
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean)
      ?.slice(0, 200) ?? 'chat task';
  return {
    goal,
    phase: i.packet ? 'execute' : 'plan',
    filesTouched: [...i.filesTouched],
    verifyStatus: 'pending',
    consecutiveMicroFailures: i.consecutiveMicroFailures,
    ...(i.packet ? { activePacket: i.packet } : {}),
  };
}

/** The persisted micro-failure counter, or 0 when it belongs to another task. */
export function trajectoryCounterFor(
  persisted: { taskId: string; consecutiveMicroFailures: number } | undefined,
  taskId: string,
): number {
  return persisted?.taskId === taskId ? persisted.consecutiveMicroFailures : 0;
}

export interface MicroChainResolution {
  chain: ResolvedModel[];
  dropped: { ref: string; reason: string }[];
}

/**
 * The micro failover chain: [trajectory] micro_models, else the [models] cheap
 * chain, filtered to tool-capable models with at least a 16k context window
 * (unknown windows pass, mirroring the router's `unfit`). An unresolvable ref
 * throws ConfigError, like every other model chain. An empty result is the
 * caller's cue to fall back to the planner.
 */
export function resolveMicroChain(config: OmnexxConfig): MicroChainResolution {
  const cheap = config.models.cheap;
  // The singular micro_model toggle (run flags) leads; micro_models extends it.
  const pinned = [
    ...(config.trajectory.micro_model ? [config.trajectory.micro_model] : []),
    ...config.trajectory.micro_models,
  ];
  const refs =
    pinned.length > 0 ? [...new Set(pinned)] : typeof cheap === 'string' ? [cheap] : cheap;
  const chain: ResolvedModel[] = [];
  const dropped: { ref: string; reason: string }[] = [];
  for (const ref of refs) {
    const model = resolveModel(ref, config);
    const profile = config.models.profiles[ref];
    if (profile && !profile.tools) {
      dropped.push({ ref, reason: 'no tool use' });
      continue;
    }
    const window = profile?.context ?? knownWindow(ref) ?? knownWindow(`${model.provider}:${model.id}`);
    if (window !== undefined && window < MICRO_MIN_CONTEXT) {
      dropped.push({ ref, reason: `context ${window} < ${MICRO_MIN_CONTEXT}` });
      continue;
    }
    chain.push(model);
  }
  return { chain, dropped };
}
