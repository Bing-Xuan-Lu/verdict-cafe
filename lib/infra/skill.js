const nodeFs = require('fs');
const os = require('os');
const path = require('path');

const ROOM_DIR = path.join(__dirname, '..', '..');
const SKILL_NAME = 'ai-meeting-host';

/**
 * 這台電腦上各家 AI 放 Skill 的地方
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 */
function skillHomes(home, env) {
  return [
    { label: 'Claude Code', root: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), sub: 'skills' },
    { label: 'Codex', root: env.CODEX_HOME || path.join(home, '.codex'), sub: 'skills' },
    { label: 'agy', root: path.join(home, '.gemini', 'config'), sub: 'skills' },
  ];
}

/**
 * 把主持會議的 Skill 裝給這台電腦上有的 AI，並填上這間會議室的實際位置
 * @param {object} [opt]
 * @param {string} [opt.home]
 * @param {NodeJS.ProcessEnv} [opt.env]
 * @param {typeof import('fs')} [opt.fs]
 * @returns {{label: string, file: string}[]} 裝到哪些地方
 */
function installSkill({ home = os.homedir(), env = process.env, fs = nodeFs } = {}) {
  const source = fs.readFileSync(path.join(ROOM_DIR, 'skill', SKILL_NAME, 'SKILL.md'), 'utf8');
  const content = source.split('{MEET_ROOM}').join(ROOM_DIR.replace(/\\/g, '/').replace(/\/$/, ''));
  return skillHomes(home, env).filter((x) => fs.existsSync(x.root)).map(({ label, root, sub }) => {
    const file = path.join(root, sub, SKILL_NAME, 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return { label, file };
  });
}

module.exports = { installSkill };
