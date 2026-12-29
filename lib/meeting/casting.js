/**
 * 入座的人對到角色名單裡的哪個角色；戰績照角色累計，對不到名單的只算在他自己的名稱上
 * @param {{role?: string, roleName?: string, muted?: boolean}} b role 可以只寫角色名稱，會補上完整職責
 * @param {object[]} roles 這台電腦的角色名單
 * @returns {{role: string, roleName: string, steps: string[], muted: boolean}}
 */
function castRole({ role = '', roleName = '', muted }, roles) {
  const text = String(role || '').trim();
  const wanted = String(roleName || '').trim();
  const picked = roles.find((r) => r.name === (wanted || text));
  if (wanted && !picked) throw new Error(`角色名單裡沒有「${wanted}」，可以選：${roles.map((r) => r.name).join('、')}`);
  if (!picked) return { role: text, roleName: '', steps: [], muted: Boolean(muted) };
  return { role: text && text !== picked.name ? text : picked.role, roleName: picked.name, steps: picked.steps || [], muted: Boolean(muted ?? picked.muted) };
}

/**
 * 角色記住的 AI 現在還能不能用；模型下架就換成會議室建議的
 * @param {{engine: string, model: string, modelLabel: string}|undefined} usual 角色名單上記的「平常由誰擔任」
 * @param {{unusable: (engine: string) => string, modelsOf: (engine: string) => {options: {value: string, label: string}[], recommended: string, defaultLabel: string}|null|undefined}} env unusable 能用就回空字串
 * @returns {{engine: string, model: string, modelLabel: string, blocked: string, note: string}|null}
 */
function checkUsual(usual, { unusable, modelsOf }) {
  if (!usual) return null;
  const checked = { ...usual, blocked: unusable(usual.engine), note: '' };
  const models = modelsOf(usual.engine);
  if (checked.blocked || !usual.model || !models || models.options.some((o) => o.value === usual.model)) return checked;
  const model = models.recommended || '';
  const modelLabel = models.options.find((o) => o.value === model)?.label || models.defaultLabel;
  return { ...checked, model, modelLabel, note: `模型 ${usual.modelLabel || usual.model} 已經沒有了，改用 ${modelLabel}` };
}

/**
 * 角色名單，附上每個角色由哪家 AI 擔任過、成績如何，以及哪種會議建議找誰
 * @param {{groups: object[], scenes: object[]}} roster 這台電腦的角色名單
 * @param {object[]} standings 照角色排好的戰績榜
 * @param {(usual: object|undefined) => object|null} [inspect] 檢查角色記住的 AI 現在能不能用
 */
function roleRoster({ groups, scenes }, standings, inspect = (usual) => usual || null) {
  return {
    scenes,
    groups: groups.map(({ group, roles }) => ({
      group,
      roles: roles.map((r) => ({
        ...r,
        usual: inspect(r.usual),
        records: standings.filter((x) => x.roleName === r.name)
          .map(({ engine, modelLabel, matches, scored, pr, avgScore, adoptRate, work }) => ({ engine, modelLabel, matches, scored, pr, avgScore, adoptRate, work })),
      })),
    })),
  };
}

module.exports = { castRole, checkUsual, roleRoster };
