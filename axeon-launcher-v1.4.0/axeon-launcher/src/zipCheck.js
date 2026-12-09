const fs = require('fs');

function isValidZip(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < 22) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      if (head[0] !== 0x50 || head[1] !== 0x4b) return false;

      const tailLen = Math.min(stat.size, 65557);
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
      // Look for ZIP End of Central Directory signature: PK\x05\x06
      for (let i = tailLen - 22; i >= 0; i--) {
        if (
          tail[i] === 0x50 &&
          tail[i + 1] === 0x4b &&
          tail[i + 2] === 0x05 &&
          tail[i + 3] === 0x06
        ) {
          return true;
        }
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return false;
  }
}

module.exports = { isValidZip };
