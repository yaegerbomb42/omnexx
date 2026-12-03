import { createServer, connect } from 'node:net';

export function portOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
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

export interface ReservedPort {
  port: number;
  release: () => Promise<void>;
}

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

export const MIN_HIGH_PORT = 10_000;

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
  return held ?? (await freePort());
}
