import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function executable() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  if (process.platform !== 'win32') return 'codex';
  try {
    return execFileSync('where.exe', ['codex.exe'], { windowsHide: true, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim().split(/\r?\n/)[0];
  } catch {
    const root = execFileSync('powershell.exe', ['-NoProfile','-Command','(Get-AppxPackage OpenAI.Codex).InstallLocation'], {windowsHide:true, encoding:'utf8'}).trim();
    if (!root) throw new Error('Install Codex or set CODEX_BIN to codex.exe.');
    return join(root,'app','resources','codex.exe');
  }
}

export async function runCodex({cwd, prompt, systemPrompt, model, addDirs = [], onEvent = () => {}, registerKill = () => {}}) {
  const env = {...process.env};
  for (const k of ['OPENAI_API_KEY','CODEX_API_KEY','OPENAI_BASE_URL','CODEX_THREAD_ID','CM_API_TOKEN','ANTHROPIC_API_KEY']) delete env[k];
  // A standalone CLI process has its own session and cannot reuse desktop IPC handles.
  for (const key of ['CODEX_WINDOWS_REGISTERED_CORE','CODEX_SESSION_ID','CODEX_TOOL_CALL_ID','CODEX_APP_TOOLS_PIPE_PATH','CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[key];
  const bin = executable();
  const opts = { cwd, env, windowsHide: true };
  const login = spawnSync(bin,['login','status'], {...opts, timeout:15000,encoding:'utf8'});
  if (login.status!==0 || !/Logged in using ChatGPT/i.test(login.stdout + login.stderr))
    throw new Error('Codex needs a ChatGPT login. Run codex login and resume.');
  const args = ['exec','--json','--ephemeral','--sandbox','workspace-write','-c','approval_policy="never"','-c','forced_login_method="chatgpt"','-c','model_provider="openai"'];
  if (model) args.push('--model', model);
  let input = systemPrompt + '\nRead CLAUDE.md for game rules. Use available Codex tools.\n' + prompt;
  for (const dir of addDirs) {
    input += '\nPlaytest report follows. Review the attached screenshots in filename order.\n' + readFileSync(join(dir,'report.json'),'utf8');
    for (const file of readdirSync(dir).filter(f=>f.endsWith('.png')).sort()) args.push('--image',join(dir,file));
  }
  const start = Date.now();
  const child = spawn(bin,[...args,'-'],opts);
  registerKill(()=>child.kill());
  const closed = new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',resolve);
  });
  let stderr='', failure='', text='', usage, turns=0;
  child.stderr.setEncoding('utf8').on('data',s=>{stderr=(stderr+s).slice(-600)});
  child.stdin.on('error',()=>{});
  child.stdin.end(input);
  for await (const line of createInterface({input:child.stdout})) {
    let ev;
    try { ev=JSON.parse(line); } catch { continue; }
    if (ev.type==='turn.failed' || ev.type==='error') failure=ev.error?.message || ev.message || 'Codex turn failed';
    if (ev.type==='turn.completed') { usage=ev.usage; turns++; }
    if (ev.type!=='item.completed') continue;
    const item=ev.item;
    if (item.type==='agent_message') {
      text=item.text;
      onEvent({kind:'text',text});
    } else if (item.type==='command_execution' || item.type==='file_change') {
      onEvent({kind:'tool',text:(item.command || item.changes?.map(c=>c.path).join(', ') || item.type).slice(0,180)});
    }
  }
  const code=await closed;
  if (code!==0 || !turns || !text) throw new Error(failure || stderr || 'Codex ended without a final answer');
  return {text, turns, usage, costUsd:0, durationMs:Date.now()-start};
}
