/**
 * @param {string} name
 * @param {boolean} [isHost]
 */
function makeAvatar(name, isHost) {
  let h = 2166136261;
  for (const ch of String(name)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const pick = (arr, shift) => arr[(h >>> shift) % arr.length];

  if (isHost) {
    return `<svg class="avatar" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#2f6fde"/>
      <circle cx="20" cy="16" r="7" fill="#fff"/><path d="M8 34c2-7 7-10 12-10s10 3 12 10" fill="#fff"/>
      <circle cx="17.5" cy="16" r="1" fill="#2f6fde"/><circle cx="22.5" cy="16" r="1" fill="#2f6fde"/></svg>`;
  }

  const bg = pick(['#e8f5e9', '#fff3e0', '#fce4ec', '#e3f2fd', '#f3e5f5', '#e0f7fa', '#fffde7'], 0);
  const skin = pick(['#f9d7b5', '#f1c27d', '#e0ac69', '#c68642', '#ffdbac'], 3);
  const shirt = pick(['#5cb85c', '#d9534f', '#f0ad4e', '#5b8def', '#9b59b6', '#16a085', '#e67e22', '#d63384'], 6);
  const hairColor = pick(['#2b2b2b', '#5a3825', '#a0522d', '#d4a017', '#444'], 9);
  const hairStyle = (h >>> 12) % 4;
  const glasses = ((h >>> 15) % 3) === 0;
  const smile = ((h >>> 17) % 2) === 0;

  const hair = [
    `<path d="M11 17c0-6 4-10 9-10s9 4 9 10c-2-3-5-4-9-4s-7 1-9 4z" fill="${hairColor}"/>`,
    `<path d="M10 19c0-7 4-12 10-12s10 5 10 12l-2 3c0-5-2-8-8-8s-8 3-8 8z" fill="${hairColor}"/>`,
    `<circle cx="20" cy="9" r="4" fill="${hairColor}"/><path d="M11 17c0-6 4-9 9-9s9 3 9 9c-2-2-5-3-9-3s-7 1-9 3z" fill="${hairColor}"/>`,
    `<path d="M10 22c-1-9 3-15 10-15s11 6 10 15c-1-6-4-9-10-9s-9 3-10 9z" fill="${hairColor}"/>`,
  ][hairStyle];

  const eyes = glasses
    ? `<circle cx="16.5" cy="18" r="2.6" fill="none" stroke="#333" stroke-width="1"/><circle cx="23.5" cy="18" r="2.6" fill="none" stroke="#333" stroke-width="1"/>
       <line x1="19.1" y1="18" x2="20.9" y2="18" stroke="#333" stroke-width="1"/><circle cx="16.5" cy="18" r="0.9" fill="#333"/><circle cx="23.5" cy="18" r="0.9" fill="#333"/>`
    : `<circle cx="16.5" cy="18" r="1.1" fill="#333"/><circle cx="23.5" cy="18" r="1.1" fill="#333"/>`;
  const mouth = smile
    ? `<path d="M17 22.5q3 2.5 6 0" stroke="#8a4a32" stroke-width="1.1" fill="none" stroke-linecap="round"/>`
    : `<line x1="18" y1="23" x2="22" y2="23" stroke="#8a4a32" stroke-width="1.1" stroke-linecap="round"/>`;

  return `<svg class="avatar" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="${bg}"/>
    <path d="M8 40c1-8 6-12 12-12s11 4 12 12z" fill="${shirt}"/>
    <rect x="17.5" y="24" width="5" height="5" fill="${skin}"/>
    <circle cx="20" cy="18" r="8" fill="${skin}"/>${hair}${eyes}${mouth}</svg>`;
}
