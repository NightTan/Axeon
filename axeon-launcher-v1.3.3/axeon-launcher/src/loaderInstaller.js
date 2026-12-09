const fs = require('fs');
const path = require('path');
const { fetchJson, downloadFile } = require('./httpUtil');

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

async function ensureForgeLoader({ mcVersion, loaderVersion, instanceDir, onLog, onProgress }) {
  let resolvedVersion = (loaderVersion || '').trim();

  if (!resolvedVersion || resolvedVersion.toLowerCase() === 'latest') {
    onLog?.(`[Loader] กำลังค้นหา Forge เวอร์ชันแนะนำสำหรับ Minecraft ${mcVersion}...`);
    onProgress?.({ stage: 'loader', percent: 15, text: 'กำลังเช็คเวอร์ชัน Forge แนะนำ...' });
    resolvedVersion = await resolveLatestForgeVersion(mcVersion);
    if (!resolvedVersion) {
      throw new Error(`ไม่พบ Forge สำหรับ Minecraft ${mcVersion} กรุณาระบุเลขเวอร์ชันเอง`);
    }
  }

  const fullVer = `${mcVersion}-${resolvedVersion}`;
  const fileName = `forge-${fullVer}-installer.jar`;
  const targetPath = path.join(instanceDir, 'loaders', fileName);

  if (!fs.existsSync(targetPath)) {
    const url = `https://maven.minecraftforge.net/net/minecraftforge/forge/${encodeURIComponent(fullVer)}/${encodeURIComponent(fileName)}`;
    onLog?.(`[Loader] กำลังดาวน์โหลด ${fileName}...`);
    onProgress?.({ stage: 'loader', percent: 45, text: `กำลังดาวน์โหลด Forge ${resolvedVersion}...` });
    await downloadFile(url, targetPath);
    onLog?.(`[Loader] ดาวน์โหลด Forge Installer เสร็จแล้ว`);
  } else {
    onLog?.(`[Loader] พบไฟล์ ${fileName} ในเครื่องแล้ว`);
  }

  return { forgeInstallerPath: targetPath };
}

async function prepareModLoader({ modLoader, mcVersion, loaderVersion, instanceDir, onLog, onProgress }) {
  const loader = (modLoader || 'vanilla').toLowerCase();
  if (loader === 'fabric') {
    return ensureFabricLoader({ mcVersion, loaderVersion, instanceDir, onLog, onProgress });
  }
  if (loader === 'forge') {
    return ensureForgeLoader({ mcVersion, loaderVersion, instanceDir, onLog, onProgress });
  }
  return {};
}

module.exports = { prepareModLoader };
