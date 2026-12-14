const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { fetchJson, fetchBuffer, downloadFile } = require('./httpUtil');
const { isValidZip } = require('./zipCheck');

function runProcess(exe, args, { cwd, onLog, tag = 'ForgeInstall' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderrBuf = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) onLog?.(`[${tag}] ${text}`);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        stderrBuf += text + '\n';
        onLog?.(`[${tag}] ${text}`);
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${tag} exited with code ${code}: ${stderrBuf.slice(-300)}`));
    });
  });
}

async function ensureFabricLoader({ mcVersion, loaderVersion, instanceDir, onLog, onProgress }) {
  let resolvedVersion = (loaderVersion || '').trim();

  if (!resolvedVersion || resolvedVersion.toLowerCase() === 'latest') {
    onLog?.(`[Loader] กำลังค้นหา Fabric Loader เวอร์ชันล่าสุดสำหรับ Minecraft ${mcVersion}...`);
    onProgress?.({ stage: 'loader', percent: 15, text: 'กำลังเช็คเวอร์ชัน Fabric ล่าสุด...' });
    const list = await fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}`);
    if (!Array.isArray(list) || !list.length) {
      throw new Error(`ไม่พบ Fabric Loader สำหรับ Minecraft ${mcVersion}`);
    }
    const stable = list.find((item) => item?.loader?.stable) || list[0];
    resolvedVersion = stable.loader.version;
  }

  const profileId = `fabric-loader-${resolvedVersion}-${mcVersion}`;
  const versionDir = path.join(instanceDir, 'versions', profileId);
  const jsonPath = path.join(versionDir, `${profileId}.json`);

  if (!fs.existsSync(jsonPath)) {
    onLog?.(`[Loader] กำลังดาวน์โหลดโปรไฟล์ Fabric ${resolvedVersion}...`);
    onProgress?.({ stage: 'loader', percent: 45, text: `กำลังติดตั้ง Fabric ${resolvedVersion}...` });
    const profileUrl = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(resolvedVersion)}/profile/json`;
    const profileJson = await fetchJson(profileUrl);
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(profileJson, null, 2), 'utf8');
    onLog?.(`[Loader] ติดตั้งโปรไฟล์ ${profileId} เรียบร้อยแล้ว`);
  } else {
    onLog?.(`[Loader] พบโปรไฟล์ ${profileId} ในเครื่องแล้ว`);
  }

  return { customVersion: profileId };
}

async function resolveLatestForgeVersion(mcVersion) {
  const promos = await fetchJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
  const map = promos?.promos || {};
  return map[`${mcVersion}-recommended`] || map[`${mcVersion}-latest`] || null;
}

async function ensureForgeLoader({ mcVersion, loaderVersion, instanceDir, javaExe, onLog, onProgress }) {
  let resolvedVersion = (loaderVersion || '').trim();

  if (!resolvedVersion || resolvedVersion.toLowerCase() === 'latest') {
    onLog?.(`[Loader] กำลังค้นหา Forge เวอร์ชันแนะนำสำหรับ Minecraft ${mcVersion}...`);
    onProgress?.({ stage: 'loader', percent: 10, text: 'กำลังเช็คเวอร์ชัน Forge แนะนำ...' });
    resolvedVersion = await resolveLatestForgeVersion(mcVersion);
    if (!resolvedVersion) {
      throw new Error(`ไม่พบ Forge สำหรับ Minecraft ${mcVersion}`);
    }
  }

  const fullVer = `${mcVersion}-${resolvedVersion}`;
  const profileId = `${mcVersion}-forge-${resolvedVersion}`;
  const profileJsonPath = path.join(instanceDir, 'versions', profileId, `${profileId}.json`);
  const patchedClientJar = path.join(
    instanceDir,
    'libraries',
    'net',
    'minecraftforge',
    'forge',
    fullVer,
    `forge-${fullVer}-client.jar`
  );

  const alreadyInstalled =
    fs.existsSync(profileJsonPath) &&
    fs.existsSync(patchedClientJar) &&
    isValidZip(patchedClientJar);

  if (alreadyInstalled) {
    onLog?.(`[Loader] พบโปรไฟล์ ${profileId} ที่ติดตั้งสมบูรณ์แล้ว (ข้ามขั้นตอนติดตั้ง)`);
    return { customVersion: profileId };
  }

  const fileName = `forge-${fullVer}-installer.jar`;
  const installerPath = path.join(instanceDir, 'loaders', fileName);

  if (!fs.existsSync(installerPath) || !isValidZip(installerPath)) {
    const url = `https://maven.minecraftforge.net/net/minecraftforge/forge/${encodeURIComponent(fullVer)}/${encodeURIComponent(fileName)}`;
    onLog?.(`[Loader] กำลังดาวน์โหลด ${fileName}...`);
    onProgress?.({ stage: 'loader', percent: 25, text: `กำลังดาวน์โหลด Forge ${resolvedVersion}...` });
    await downloadFile(url, installerPath);
    if (!isValidZip(installerPath)) {
      try { fs.unlinkSync(installerPath); } catch (_) {}
      throw new Error('ไฟล์ติดตั้ง Forge เสียหาย กรุณาลองใหม่อีกครั้ง');
    }
  }

  // Forge --installClient requires launcher_profiles.json in instanceDir
  const profilesFile = path.join(instanceDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesFile)) {
    fs.writeFileSync(profilesFile, JSON.stringify({ profiles: {} }, null, 2), 'utf8');
  }

  const javaBin = javaExe || (process.platform === 'win32' ? 'javaw' : 'java');
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      onLog?.(`[Loader] กำลังติดตั้ง Forge ${resolvedVersion} ลงในเครื่อง (ครั้งที่ ${attempt}/3)...`);
      onProgress?.({
        stage: 'loader',
        percent: 55,
        text: `กำลังติดตั้ง Forge ${resolvedVersion} (ทำแค่ครั้งแรกครั้งเดียว)...`
      });
      await runProcess(
        javaBin,
        [
          '-Djava.net.preferIPv4Stack=true',
          '-Dsun.net.client.defaultConnectTimeout=30000',
          '-Dsun.net.client.defaultReadTimeout=60000',
          '-jar',
          installerPath,
          '--installClient',
          instanceDir
        ],
        { cwd: instanceDir, onLog }
      );
      if (fs.existsSync(profileJsonPath) && fs.existsSync(patchedClientJar) && isValidZip(patchedClientJar)) {
        onLog?.(`[Loader] ติดตั้ง Forge ${profileId} สำเร็จสมบูรณ์!`);
        onProgress?.({ stage: 'loader', percent: 90, text: 'ติดตั้ง Forge สำเร็จแล้ว' });
        return { customVersion: profileId };
      }
      throw new Error('ติดตั้ง Forge ไม่ครบไฟล์ที่จำเป็น');
    } catch (err) {
      lastErr = err;
      onLog?.(`[Loader] ติดตั้งรอบที่ ${attempt} ไม่สำเร็จ: ${err.message}`);
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  throw lastErr || new Error('ไม่สามารถติดตั้ง Forge ได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่');
}

// ---------------------------------------------------------------------------
// NeoForge (Minecraft 1.20.2+). Versions are "<mcMinor>.<mcPatch>.<build>",
// e.g. Minecraft 1.21.1 → NeoForge 21.1.x. Profile id: neoforge-<version>.
// ---------------------------------------------------------------------------
const NEOFORGE_MAVEN = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

function neoForgePrefix(mcVersion) {
  const [, minor = 0, patch = 0] = String(mcVersion).split('.').map((n) => parseInt(n, 10) || 0);
  return `${minor}.${patch}.`;
}

function compareNumericVersions(a, b) {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

async function resolveLatestNeoForgeVersion(mcVersion) {
  const xml = (await fetchBuffer(`${NEOFORGE_MAVEN}/maven-metadata.xml`)).toString('utf8');
  const prefix = neoForgePrefix(mcVersion);
  const all = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]).filter((v) => v.startsWith(prefix));
  const stable = all.filter((v) => !/beta|alpha|rc/i.test(v));
  const pool = stable.length ? stable : all;
  pool.sort(compareNumericVersions);
  return pool[pool.length - 1] || null;
}

async function ensureNeoForgeLoader({ mcVersion, loaderVersion, instanceDir, javaExe, onLog, onProgress }) {
  let resolvedVersion = (loaderVersion || '').trim();
  if (!resolvedVersion || resolvedVersion.toLowerCase() === 'latest') {
    onLog?.(`[Loader] กำลังค้นหา NeoForge ล่าสุดสำหรับ Minecraft ${mcVersion}...`);
    onProgress?.({ stage: 'loader', percent: 10, text: 'กำลังเช็คเวอร์ชัน NeoForge ล่าสุด...' });
    resolvedVersion = await resolveLatestNeoForgeVersion(mcVersion);
    if (!resolvedVersion) throw new Error(`ไม่พบ NeoForge สำหรับ Minecraft ${mcVersion}`);
  }
  if (!resolvedVersion.startsWith(neoForgePrefix(mcVersion))) {
    throw new Error(`NeoForge ${resolvedVersion} ไม่ตรงกับ Minecraft ${mcVersion} (ต้องขึ้นต้นด้วย ${neoForgePrefix(mcVersion)})`);
  }

  const profileId = `neoforge-${resolvedVersion}`;
  const profileJsonPath = path.join(instanceDir, 'versions', profileId, `${profileId}.json`);
  const patchedClientJar = path.join(instanceDir, 'libraries', 'net', 'neoforged', 'neoforge', resolvedVersion, `neoforge-${resolvedVersion}-client.jar`);
  const isComplete = () => fs.existsSync(profileJsonPath) && fs.existsSync(patchedClientJar) && isValidZip(patchedClientJar);

  if (isComplete()) {
    onLog?.(`[Loader] พบโปรไฟล์ ${profileId} ที่ติดตั้งสมบูรณ์แล้ว (ข้ามขั้นตอนติดตั้ง)`);
    return { customVersion: profileId, loaderVersion: resolvedVersion };
  }

  const fileName = `neoforge-${resolvedVersion}-installer.jar`;
  const installerPath = path.join(instanceDir, 'loaders', fileName);
  if (!fs.existsSync(installerPath) || !isValidZip(installerPath)) {
    onLog?.(`[Loader] กำลังดาวน์โหลด ${fileName}...`);
    onProgress?.({ stage: 'loader', percent: 25, text: `กำลังดาวน์โหลด NeoForge ${resolvedVersion}...` });
    await downloadFile(`${NEOFORGE_MAVEN}/${encodeURIComponent(resolvedVersion)}/${encodeURIComponent(fileName)}`, installerPath);
    if (!isValidZip(installerPath)) {
      try { fs.unlinkSync(installerPath); } catch (_) {}
      throw new Error('ไฟล์ติดตั้ง NeoForge เสียหาย กรุณาลองใหม่อีกครั้ง');
    }
  }

  const profilesFile = path.join(instanceDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesFile)) {
    fs.writeFileSync(profilesFile, JSON.stringify({ profiles: {} }, null, 2), 'utf8');
  }

  const javaBin = javaExe || (process.platform === 'win32' ? 'javaw' : 'java');
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      onLog?.(`[Loader] กำลังติดตั้ง NeoForge ${resolvedVersion} (ครั้งที่ ${attempt}/3)...`);
      onProgress?.({ stage: 'loader', percent: 55, text: `กำลังติดตั้ง NeoForge ${resolvedVersion} (ทำแค่ครั้งแรกครั้งเดียว)...` });
      await runProcess(
        javaBin,
        ['-Djava.net.preferIPv4Stack=true', '-jar', installerPath, '--install-client', instanceDir],
        { cwd: instanceDir, onLog, tag: 'NeoForgeInstall' }
      );
      if (isComplete()) {
        onLog?.(`[Loader] ติดตั้ง NeoForge ${profileId} สำเร็จสมบูรณ์!`);
        onProgress?.({ stage: 'loader', percent: 90, text: 'ติดตั้ง NeoForge สำเร็จแล้ว' });
        return { customVersion: profileId, loaderVersion: resolvedVersion };
      }
      throw new Error('ติดตั้ง NeoForge ไม่ครบไฟล์ที่จำเป็น');
    } catch (err) {
      lastErr = err;
      onLog?.(`[Loader] ติดตั้งรอบที่ ${attempt} ไม่สำเร็จ: ${err.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr || new Error('ไม่สามารถติดตั้ง NeoForge ได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่');
}

async function prepareModLoader({ modLoader, mcVersion, loaderVersion, instanceDir, javaExe, onLog, onProgress }) {
  const loader = (modLoader || 'vanilla').toLowerCase();
  if (loader === 'fabric') {
    return ensureFabricLoader({ mcVersion, loaderVersion, instanceDir, onLog, onProgress });
  }
  if (loader === 'forge') {
    return ensureForgeLoader({ mcVersion, loaderVersion, instanceDir, javaExe, onLog, onProgress });
  }
  if (loader === 'neoforge') {
    return ensureNeoForgeLoader({ mcVersion, loaderVersion, instanceDir, javaExe, onLog, onProgress });
  }
  return {};
}

module.exports = { prepareModLoader, resolveLatestNeoForgeVersion };
