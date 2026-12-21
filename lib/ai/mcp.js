/**
 * 勾選的名稱要在這位與會者的清單裡才算數，回傳整理過的名稱
 * @param {import('../providers').Provider} provider
 * @param {string} dir
 * @param {string[]} names
 */
function validate(provider, dir, names) {
  const wanted = [...new Set((names || []).map(String).filter(Boolean))];
  if (!wanted.length) return [];
  if (!provider.mcp.supported) throw new Error(`${provider.label} 的 MCP 會議室還沒支援`);
  const have = provider.mcp.listFor(dir).map((s) => s.name);
  const missing = wanted.filter((n) => !have.includes(n));
  if (missing.length) throw new Error(`這位與會者沒有這些 MCP：${missing.join('、')}（可用：${have.join('、') || '無'}）`);
  return wanted;
}

module.exports = { validate };
