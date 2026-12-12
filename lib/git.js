import { execFile } from 'node:child_process';

export function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.message = `git ${args.join(' ')}: ${stderr || err.message}`; return reject(err); }
      resolve(stdout.trim());
    });
  });
}

/** Stage everything and commit if anything changed. Returns true if a commit was made. */
export async function commitAll(cwd, message) {
  await git(cwd, ['add', '-A']);
  const status = await git(cwd, ['status', '--porcelain']);
  if (!status) return false;
  await git(cwd, ['-c', 'user.name=Game Factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', message]);
  return true;
}
