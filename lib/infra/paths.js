const path = require('path');

/** 會議室自己的資料都放這裡：會議紀錄、回放、決議檔、摘要、白名單 */
const DATA_DIR = path.join(__dirname, '..', '..', 'data');

module.exports = { DATA_DIR };
