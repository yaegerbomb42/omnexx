/**
 * Minimal sd_notify client (systemd service notification protocol) so a
 * `Type=notify` unit can tell "alive and making progress" from "hung but
 * alive": the daemon sends READY=1 after boot and WATCHDOG=1 only while its
 * loop keeps making progress. When progress stops, the pings stop and
 * systemd's WatchdogSec restarts the service.
 *
 * Transport: a datagram to the unix socket named by $NOTIFY_SOCKET (a
 * filesystem path, or `@name` for an abstract socket). Best-effort by
 * design — notification failure must never take the daemon down.
 */
import { createSocket } from 'node:dgram';

/** Resolve the NOTIFY_SOCKET address: `@name` → abstract socket `\0name`. */
export function notifySocketAddress(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw.startsWith('@') ? `\0${raw.slice(1)}` : raw;
}

/**
 * Minimal unix-datagram socket surface. Node supports `unix_dgram` at
 * runtime; the bundled @types/node SocketType union lags behind, hence the
 * structural cast.
 */
interface UnixDgramSocket {
  on(event: 'error', cb: () => void): void;
  send(msg: string, address: string, cb: () => void): void;
  close(): void;
}

/** Send one sd_notify datagram (e.g. `READY=1`, `WATCHDOG=1`). Never throws. */
export function sdNotify(state: string, env: NodeJS.ProcessEnv = process.env): void {
  const address = notifySocketAddress(env.NOTIFY_SOCKET);
  if (address === undefined) return;
  try {
    const socket = (createSocket as unknown as (type: string) => UnixDgramSocket)('unix_dgram');
    socket.on('error', () => {
      socket.close();
    });
    socket.send(state, address, () => {
      socket.close();
    });
  } catch {
    // Best-effort: a missing/broken notify socket is not a daemon failure.
  }
}

/**
 * Whether a watchdog ping is due: the loop must have made progress within
 * the freshness window. A hung loop stops pinging and systemd restarts it.
 */
export function shouldHeartbeat(
  lastProgressAtMs: number,
  nowMs: number,
  freshnessWindowMs: number,
): boolean {
  return nowMs - lastProgressAtMs <= freshnessWindowMs;
}
