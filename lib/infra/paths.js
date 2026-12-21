const path = require('path');

/** 會議室自己的資料都放這裡；測試時換到別的資料夾，才不會混進真的會議紀錄 */
const DATA_DIR = process.env.MEET_DATA_DIR || path.join(__dirname, '..', '..', 'data');

module.exports = { DATA_DIR };
