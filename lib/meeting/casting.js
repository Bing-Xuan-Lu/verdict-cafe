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
 * 角色名單，附上每個角色由哪家 AI 擔任過、成績如何，以及哪種會議建議找誰
 * @param {{groups: object[], scenes: object[]}} roster 這台電腦的角色名單
 * @param {object[]} standings 照角色排好的戰績榜
 */
function roleRoster({ groups, scenes }, standings) {
  return {
    scenes,
    groups: groups.map(({ group, roles }) => ({
      group,
      roles: roles.map((r) => ({
        ...r,
        records: standings.filter((x) => x.roleName === r.name)
          .map(({ engine, modelLabel, matches, pr, avgScore, adoptRate }) => ({ engine, modelLabel, matches, pr, avgScore, adoptRate })),
      })),
    })),
  };
}

module.exports = { castRole, roleRoster };
