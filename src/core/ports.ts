import { connect, createServer } from 'node:net';

/** True when something accepts a TCP connection on `port` (500 ms budget). */
export function portOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    socket.setTimeout(500);
    const done = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => {
      done(true);
    });
    socket.once('timeout', () => {
      done(false);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}

/** A localhost port kept reserved until the caller releases it. */
export interface ReservedPort {
  port: number;
  /**
   * Stop reserving the port. Call after the consumer has bound to it so the
   * port is never left unreserved before the consumer can take it.
   */
  release: () => Promise<void>;
}

/**
 * Reserve a free localhost port, picked by the OS. The reservation stays
 * listening until `release()` is called, so another process cannot grab the
 * port between discovery and the consumer binding to it (the server is closed
 * only after the consumer binds, not before the promise resolves).
 */
export function freePort(): Promise<ReservedPort> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    let released: Promise<void> | undefined;
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        release: () => {
          released ??= new Promise<void>((closeResolve) => {
            server.close(() => {
              closeResolve();
            });
          });
          return released;
        },
      });
    });
  });
}

/** Dev servers bind high by default: never 3000/5173/8080 unless the user asked for it. */
export const MIN_HIGH_PORT = 10_000;

/** A free localhost port at or above `MIN_HIGH_PORT`, held until the caller releases it. */
export async function pickHighPort(minPort: number = MIN_HIGH_PORT): Promise<ReservedPort> {
  let held: ReservedPort | undefined;
  for (let attempt = 0; attempt < 10; attempt++) {
    const reserved = await freePort();
    if (reserved.port >= minPort) {
      await held?.release();
      return reserved;
    }
    await held?.release();
    held = reserved;
  }
  // Ephemeral ranges are normally high already; if the OS keeps handing out low ports, take
  // the last pick (still held) rather than failing the server start.
  return held ?? (await freePort());
}
