import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import net from 'node:net';

// Keep loopback fixtures independent of provider credentials and user media.
export const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|TMPDIR|TMP|TEMP|XDG_.*|SYSTEMROOT)$/.test(key)));

export function freePort() {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function launchIn(artifactDir) {
  return function startProcess(command, args, logFile, environment = env) {
    const log = createWriteStream(logFile);
    const child = spawn(command, args, { cwd: artifactDir, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.once('close', () => log.end());
    return child;
  };
}

export async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await done; } finally { clearTimeout(kill); }
}
