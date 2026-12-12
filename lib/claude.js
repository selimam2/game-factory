// Runs one Claude Code agent headlessly (`claude -p`) in a working directory,
// streaming its progress as events. Uses the user's existing Claude Code login.
import { spawn } from 'node:child_process';

// Agents may read/write files in their worktree and run a few safe commands.
// Everything else (network, arbitrary shell, git push...) is denied in headless mode.
const ALLOWED_TOOLS = [
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'TodoWrite',
  'Bash(node --check:*)', 'Bash(node -e:*)', 'Bash(ls:*)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)',
];

export function runAgent({ cwd, prompt, systemPrompt, model, addDirs = [], onEvent = () => {}, registerKill = () => {} }) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
      '--allowedTools', ALLOWED_TOOLS.join(',')];
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    if (model) args.push('--model', model);
    for (const d of addDirs) args.push('--add-dir', d);

    const env = { ...process.env };
    delete env.CLAUDECODE; // allow running from inside a Claude Code session
    delete env.CLAUDE_CODE_ENTRYPOINT;

    const child = spawn(process.env.CLAUDE_BIN || 'claude', args, { cwd, env, windowsHide: true });
    registerKill(() => child.kill());
    child.stdin.end(prompt);

    let buf = '', result = null, stderr = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant') {
          for (const c of ev.message?.content || []) {
            if (c.type === 'text' && c.text.trim()) onEvent({ kind: 'text', text: c.text.trim() });
            if (c.type === 'tool_use') onEvent({ kind: 'tool', text: describeTool(c.name, c.input) });
          }
        } else if (ev.type === 'result') {
          result = ev;
        }
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => reject(new Error(`could not start claude CLI: ${e.message}`)));
    child.on('close', (code) => {
      if (!result) return reject(new Error(`claude exited with code ${code}: ${stderr.slice(-500)}`));
      resolve({
        text: result.result || '',
        isError: !!result.is_error,
        costUsd: result.total_cost_usd || 0,
        turns: result.num_turns,
        durationMs: result.duration_ms,
      });
    });
  });
}

function describeTool(name, input = {}) {
  const short = (p) => String(p || '').replace(/\\/g, '/').split('/').slice(-3).join('/');
  switch (name) {
    case 'Write': return `✍️ write ${short(input.file_path)}`;
    case 'Edit': case 'MultiEdit': return `✏️ edit ${short(input.file_path)}`;
    case 'Read': return `📖 read ${short(input.file_path)}`;
    case 'Bash': return `$ ${String(input.command).slice(0, 120)}`;
    case 'Glob': case 'Grep': return `🔎 ${name.toLowerCase()} ${input.pattern}`;
    case 'TodoWrite': return `🗒️ plan: ${(input.todos || []).map((t) => t.content).slice(0, 4).join(' · ')}`;
    default: return `🔧 ${name}`;
  }
}
