import net from 'node:net';

/** The EICAR test file: harmless, and reported as a virus by every scanner. */
export const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/**
 * A minimal clamd for tests: answers zPING and zINSTREAM, and reports EICAR as found.
 * `mode: 'hang'` never answers, to test the timeout.
 */
export async function fakeClamd(mode: 'ok' | 'hang' = 'ok') {
  let scans = 0;
  const open = new Set<net.Socket>();
  // 'hang' keeps the connection open after the client finishes sending, like a stuck scanner.
  const server = net.createServer({ allowHalfOpen: mode === 'hang' }, (s) => {
    open.add(s);
    s.on('close', () => open.delete(s));
    let buf = Buffer.alloc(0);
    let command: string | null = null;
    let data = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (command === null) {
        const z = buf.indexOf(0);
        if (z < 0) return;
        command = buf.subarray(0, z).toString();
        buf = buf.subarray(z + 1);
        if (command === 'zPING') return void s.end('PONG\0');
      }
      if (command !== 'zINSTREAM') return void s.end('UNKNOWN COMMAND\0');
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (buf.length < 4 + n) return;
        if (n === 0) {
          scans++;
          if (mode === 'hang') return;
          const found = data.toString('latin1').includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE');
          return void s.end(found ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
        }
        data = Buffer.concat([data, buf.subarray(4, 4 + n)]);
        buf = buf.subarray(4 + n);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    address: `127.0.0.1:${port}`,
    get scans() {
      return scans;
    },
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        for (const c of open) c.destroy();
      }),
  };
}
