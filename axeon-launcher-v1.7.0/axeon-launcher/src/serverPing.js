const net = require('net');

function writeVarInt(value) {
  const bytes = [];
  let val = value >>> 0;
  while (true) {
    if ((val & ~0x7f) === 0) {
      bytes.push(val);
      break;
    }
    bytes.push((val & 0x7f) | 0x80);
    val >>>= 7;
  }
  return Buffer.from(bytes);
}

function readVarInt(buffer, offset) {
  let numRead = 0;
  let result = 0;
  let read;
  do {
    if (offset + numRead >= buffer.length) return null;
    read = buffer[offset + numRead];
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead++;
    if (numRead > 5) throw new Error('VarInt too big');
  } while ((read & 0x80) !== 0);
  return { value: result, size: numRead };
}

function createPacket(packetId, data) {
  const idBuf = writeVarInt(packetId);
  const body = Buffer.concat([idBuf, data]);
  return Buffer.concat([writeVarInt(body.length), body]);
}

function pingMinecraftServer(host, port = 25565, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!host) return resolve({ online: false, error: 'No host configured' });
    const startTime = Date.now();
    const socket = net.createConnection({ host, port: Number(port) || 25565 });
    let buffer = Buffer.alloc(0);
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (_) {}
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => finish({ online: false, error: 'Timeout' }));
    socket.on('error', (err) => finish({ online: false, error: err.message }));

    socket.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(Number(port) || 25565, 0);

      const handshakeData = Buffer.concat([
        writeVarInt(763),
        writeVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        writeVarInt(1)
      ]);
      socket.write(createPacket(0x00, handshakeData));
      socket.write(createPacket(0x00, Buffer.alloc(0)));
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        const lenInfo = readVarInt(buffer, 0);
        if (!lenInfo) return;
        const totalNeeded = lenInfo.size + lenInfo.value;
        if (buffer.length < totalNeeded) return;

        let offset = lenInfo.size;
        const idInfo = readVarInt(buffer, offset);
        if (!idInfo) return;
        offset += idInfo.size;

        const strLenInfo = readVarInt(buffer, offset);
        if (!strLenInfo) return;
        offset += strLenInfo.size;

        const jsonStr = buffer.subarray(offset, offset + strLenInfo.value).toString('utf8');
        const status = JSON.parse(jsonStr);
        finish({
          online: true,
          latency: Date.now() - startTime,
          playersOnline: status?.players?.online ?? 0,
          playersMax: status?.players?.max ?? 0,
          version: status?.version?.name ?? '',
          playersSample: Array.isArray(status?.players?.sample)
            ? status.players.sample
                .filter((p) => p && p.name && !/^anonymous/i.test(p.name))
                .slice(0, 12)
                .map((p) => ({ name: p.name, id: p.id || '' }))
            : []
        });
      } catch (err) {
        finish({ online: false, error: err.message });
      }
    });
  });
}

module.exports = { pingMinecraftServer };
