const LOCAL_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * 這個請求是不是別的網站送來的。只聽 127.0.0.1 擋不住使用者自己的瀏覽器：
 * 他開著的任何網頁都能對本機送請求，也能把自己的網域指到 127.0.0.1 來讀內容
 * @param {{host?: string, origin?: string}} headers 命令列工具不會帶 origin
 */
function isForeign({ host = '', origin }) {
  if (!LOCAL_NAMES.has(host.toLowerCase().replace(/:\d+$/, ''))) return true;
  return origin !== undefined && origin.toLowerCase() !== `http://${host.toLowerCase()}`;
}

module.exports = { isForeign };
