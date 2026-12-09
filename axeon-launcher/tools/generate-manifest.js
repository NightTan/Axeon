#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { dir: './pack', baseUrl: 'https://cdn.example.com/pack', out: './manifest.json' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) args.dir = argv[++i];
    else if (argv[i] === '--base-url' && argv[i + 1]) args.baseUrl = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function sha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function walkFiles(rootDir, currentDir = rootDir, list = []) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, full, list);
    } else {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      list.push({ full, rel });
    }
  }
  return list;
}

function main() {
  const { dir, baseUrl, out } = parseArgs(process.argv);
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) {
    console.error(`ไม่พบโฟลเดอร์: ${absDir}`);
    process.exit(1);
  }

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const entries = walkFiles(absDir);
  const files = entries.map(({ full, rel }) => ({
    path: rel,
    sha256: sha256(full),
    size: fs.statSync(full).size,
    url: `${cleanBase}/${rel.split('/').map(encodeURIComponent).join('/')}`
  }));

  const manifest = {
    generatedAt: new Date().toISOString(),
    managedDirs: ['mods'],
    files
  };

  fs.writeFileSync(path.resolve(out), JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`สร้าง ${out} สำเร็จ (${files.length} ไฟล์)`);
}

main();
