import { spawn } from 'node:child_process';
import { AppError } from './logger.js';

/**
 * Runs one program without a shell and returns { code, stdout }. Input goes to
 * stdin only. stderr is discarded, never read. The child leads its own process
 * group, so a timeout, oversized output or shutdown ends everything it started.
 */
export function runCli(bin, args, { cwd, env, input = '', timeoutMs, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw new AppError('claude_stopped');
    const child = spawn(bin, args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    let failure = null;
    let hardKill;
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const fail = (code, sig) => {
      if (failure) return;
      failure = new AppError(code);
      killGroup(sig);
      child.stdout.destroy(); // a stray grandchild must not hold the pipe open
      hardKill = setTimeout(killGroup, 2000, 'SIGKILL');
    };
    const onAbort = () => { fail('claude_stopped', 'SIGKILL'); killGroup('SIGKILL'); };
    const timer = setTimeout(() => fail('claude_timeout', 'SIGTERM'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', () => { cleanup(); reject(new AppError('claude_cli_unavailable')); });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) fail('claude_output_too_large', 'SIGKILL');
      else chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (failure) killGroup('SIGKILL'); // anything that ignored SIGTERM
      cleanup();
      if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
    child.stdin.on('error', () => {}); // the child may exit before reading everything
    child.stdin.end(input);
  });
}
