// Minimal Codemagic REST API v3 client (https://codemagic.io/api/v3/schema).
// Auth: x-auth-token (Codemagic → Teams → Personal Account → Integrations → Codemagic API).
const BASE = process.env.CODEMAGIC_API_BASE || 'https://codemagic.io/api/v3'; // overridable for tests

export const TERMINAL = new Set(['finished', 'failed', 'canceled', 'timeout', 'skipped']);

export function codemagic(token) {
  if (!token) throw new Error('Codemagic API token not set (dashboard → game → iOS, or CM_API_TOKEN).');
  async function call(method, path, body) {
    const r = await fetch(BASE + path, {
      method,
      headers: { 'x-auth-token': token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    if (!r.ok) {
      const msg = json?.error || json?.message || json?.detail || text.slice(0, 300) || r.statusText;
      const err = new Error(`Codemagic ${method} ${path}: ${r.status} ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
      err.status = r.status;
      throw err;
    }
    return json;
  }
  const unwrap = (j) => (j && typeof j === 'object' && 'data' in j ? j.data : j);

  return {
    /** Apps visible to the token, optionally filtered by name. */
    async listApps(name) {
      const q = new URLSearchParams({ page_size: '100', ...(name ? { name } : {}) });
      const j = await call('GET', `/user/apps?${q}`);
      const d = unwrap(j);
      return Array.isArray(d) ? d : d?.items || d?.results || j?.items || [];
    },
    /** Starts a codemagic.yaml workflow on a branch. Returns the build id. */
    async startBuild(appId, workflowId, branch = 'main') {
      const j = await call('POST', `/apps/${encodeURIComponent(appId)}/builds`, { workflow_id: workflowId, branch });
      const d = unwrap(j);
      const id = d?.id || d?.build_id || j?.buildId;
      if (!id) throw new Error(`Codemagic accepted the build but returned no id: ${JSON.stringify(j).slice(0, 200)}`);
      return id;
    },
    /** Build details; returns null while the new build is not visible yet (404) or on a transient server error. */
    async getBuild(buildId) {
      try { return unwrap(await call('GET', `/builds/${encodeURIComponent(buildId)}`)); }
      catch (e) { if (e.status === 404 || e.status >= 500) return null; throw e; } // 5xx: Codemagic hiccup, poll again
    },
    async cancelBuild(buildId) {
      try { await call('POST', `/builds/${encodeURIComponent(buildId)}/cancel`); } catch (e) { if (e.status !== 409) throw e; }
    },
    buildUrl: (appId, buildId) => `https://codemagic.io/app/${appId}/build/${buildId}`,
  };
}
