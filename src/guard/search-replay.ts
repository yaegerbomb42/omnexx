/**
 * Identical searches on an unchanged tree: re-running ripgrep cannot change the result, but
 * it costs the scan and a process spawn every time the model repeats itself. The search tool
 * keys completed searches by (repo root, directory, target, pattern, glob, tree fingerprint);
 * a hit replays the recorded result (re-redacted per call) with a "tree unchanged" marker
 * instead of re-executing. Any edit changes the fingerprint and misses, so checking a fix
 * always searches for real. Failures are never stored, and the cache is bounded.
 */

export interface SearchReplayHit {
  /** The formatted hits text before redaction; undefined when the search found nothing. */
  hits?: string;
  /** The per-file cap note that followed the hits, if any. */
  perFile: string;
  /** Wall time the original execution took; a replay saves roughly this. */
  ms: number;
}

interface Entry extends SearchReplayHit {
  key: string;
}

const MAX_ENTRIES = 64;
/** Recorded result text worth keeping; larger results re-run rather than pin memory. */
const MAX_STORED_CHARS = 256_000;

export class SearchReplayCache {
  private readonly entries = new Map<string, Entry>();

  private key(
    root: string,
    dir: string,
    target: string,
    pattern: string,
    glob: string | undefined,
    fingerprint: string,
  ): string {
    return `${root}\0${dir}\0${target}\0${pattern}\0${glob ?? ''}\0${fingerprint}`;
  }

  lookup(
    root: string,
    dir: string,
    target: string,
    pattern: string,
    glob: string | undefined,
    fingerprint: string,
  ): SearchReplayHit | undefined {
    const hit = this.entries.get(this.key(root, dir, target, pattern, glob, fingerprint));
    return hit
      ? { ...(hit.hits !== undefined ? { hits: hit.hits } : {}), perFile: hit.perFile, ms: hit.ms }
      : undefined;
  }

  store(
    root: string,
    dir: string,
    target: string,
    pattern: string,
    glob: string | undefined,
    fingerprint: string,
    rendered: { hits?: string; perFile: string },
    ms: number,
  ): void {
    if ((rendered.hits?.length ?? 0) + rendered.perFile.length > MAX_STORED_CHARS) return;
    const key = this.key(root, dir, target, pattern, glob, fingerprint);
    this.entries.delete(key);
    this.entries.set(key, {
      key,
      ...(rendered.hits !== undefined ? { hits: rendered.hits } : {}),
      perFile: rendered.perFile,
      ms,
    });
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Process-wide: one harness process serves one run's tools, keyed by repo root regardless. */
export const searchReplayCache = new SearchReplayCache();

/** Marker prepended to a replayed result so the model knows no re-execution happened. */
export const SEARCH_REPLAY_MARKER =
  '[cached: working tree unchanged since this search last ran; edit a file to re-run for real]';
