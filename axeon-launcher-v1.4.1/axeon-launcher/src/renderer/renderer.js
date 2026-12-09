const $ = (id) => document.getElementById(id);

let appConfig = {};
let settings = {};

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
}

function appendLog(line) {
  const box = $('logOutput');
  const time = new Date().toLocaleTimeString('th-TH', { hour12: false });
  box.textContent += `[${time}] ${line}\n`;
  box.scrollTop = box.scrollHeight;
}

function updateHeroBadges() {
  $('serverAddressText').textContent = `${settings.serverIp}:${settings.serverPort}`;
  $('versionPill').textContent = `MC ${settings.minecraftVersion}`;
  const loaderLabel = (settings.modLoader || 'vanilla').toUpperCase();
  const loaderVer = settings.modLoader === 'vanilla' ? '' : ` ${settings.modLoaderVersion || 'latest'}`;
  $('loaderPill').textContent = `${loaderLabel}${loaderVer}`;
  $('ramPill').textContent = `RAM ${settings.ramGb} GB`;
}

function renderProfile(profile) {
  if (!profile) {
    $('accountSignedOut').classList.remove('hidden');
    $('accountSignedIn').classList.add('hidden');
    return;
  }
  $('accountSignedOut').classList.add('hidden');
  $('accountSignedIn').classList.remove('hidden');
  $('playerName').textContent = profile.name;
  $('playerType').textContent = profile.type === 'microsoft' ? 'Microsoft Account' : 'Offline Dev Mode';
  $('playerAvatar').src = `https://mc-heads.net/avatar/${encodeURIComponent(profile.name)}/64`;
}

async function refreshPing() {
  $('statusText').textContent = 'กำลังเช็คสถานะ...';
  const res = await window.launcherAPI.pingServer(settings.serverIp, settings.serverPort);
  const dot = $('statusDot');
  if (res.online) {
    dot.classList.remove('offline');
    dot.classList.add('online');
    $('statusText').textContent = `ออนไลน์ (${res.latency} ms)`;
    $('playersText').textContent = `${res.playersOnline} / ${res.playersMax} ผู้เล่น`;
  } else {
    dot.classList.remove('online');
    dot.classList.add('offline');
    $('statusText').textContent = 'ออฟไลน์ / เชื่อมต่อไม่ได้';
    $('playersText').textContent = '0 / 0 ผู้เล่น';
  }
}

async function refreshLocalMods() {
  const mods = await window.launcherAPI.listLocalMods();
  $('modCountBadge').textContent = String(mods.filter((m) => m.enabled).length);
  const list = $('modsList');
  list.innerHTML = '';
  if (!mods.length) {
    list.innerHTML = '<div class="mod-row"><span class="muted">ยังไม่มีไฟล์มอดในโฟลเดอร์ mods — ลากไฟล์ .jar มาวางด้านบน หรือกดปุ่มซิงก์จาก Manifest</span></div>';
    return;
  }
  for (const m of mods) {
    const row = document.createElement('div');
    row.className = `mod-row ${m.enabled ? '' : 'disabled'}`;
    row.innerHTML = `
      <div class="mod-info">
        <span class="mod-name">${m.name}</span>
        <span class="muted small">${m.sizeMb} MB • ${m.enabled ? 'เปิดใช้งาน' : 'ปิดไว้ชั่วคราว'}</span>
      </div>
      <div class="mod-actions">
        <button class="btn btn-ghost btn-toggle">${m.enabled ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}</button>
        <button class="btn btn-danger-ghost btn-del">ลบ</button>
      </div>
    `;
    row.querySelector('.btn-toggle').addEventListener('click', async () => {
      await window.launcherAPI.toggleMod(m.name);
      refreshLocalMods();
    });
    row.querySelector('.btn-del').addEventListener('click', async () => {
      await window.launcherAPI.deleteMod(m.name);
      showToast(`ลบ ${m.name} แล้ว`);
      refreshLocalMods();
    });
    list.appendChild(row);
  }
}

function renderNews(items) {
  const wrap = $('newsList');
  wrap.innerHTML = '';
  for (const n of items || []) {
    const card = document.createElement('article');
    card.className = 'news-card';
    card.innerHTML = `
      <div class="news-meta"><span>${n.tag || 'NEWS'}</span><span>${n.date || ''}</span></div>
      <h3>${n.title || ''}</h3>
      <p>${n.body || ''}</p>
    `;
    wrap.appendChild(card);
  }
}

function bindTabs() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'mods') refreshLocalMods();
    });
  });
}

function bindDragAndDrop() {
  const zone = $('dropZone');
  ['dragenter', 'dragover'].forEach((ev) => {
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    zone.addEventListener(ev, (e) => {
      e.preventDefault();
      zone.classList.remove('drag-over');
    });
  });
  zone.addEventListener('drop', async (e) => {
    const files = Array.from(e.dataTransfer?.files || [])
      .map((f) => f.path)
      .filter((p) => p && p.toLowerCase().endsWith('.jar'));
    if (!files.length) {
      showToast('กรุณาลากเฉพาะไฟล์มอดนามสกุล .jar');
      return;
    }
    const res = await window.launcherAPI.addLocalModsPaths(files);
    showToast(`เพิ่มมอดแล้ว ${res.added} ไฟล์`);
    refreshLocalMods();
  });
}

async function init() {
  bindTabs();
  bindDragAndDrop();

  $('btnMinimize').addEventListener('click', () => window.launcherAPI.minimizeWindow());
  $('btnClose').addEventListener('click', () => window.launcherAPI.closeWindow());

  $('btnCheckUpdate').addEventListener('click', async () => {
    const res = await window.launcherAPI.checkAppUpdate();
    if (!res.ok && res.message) showToast(res.message);
  });

  $('btnInstallUpdate').addEventListener('click', () => {
    window.launcherAPI.installAppUpdate();
  });

  window.launcherAPI.onUpdateStatus((payload) => {
    const banner = $('updateBanner');
    const text = $('updateBannerText');
    const btn = $('btnInstallUpdate');
    if (payload.state === 'downloading') {
      banner.classList.remove('hidden');
      btn.classList.add('hidden');
      text.textContent = payload.message || 'กำลังดาวน์โหลดอัปเดต...';
    } else if (payload.state === 'ready') {
      banner.classList.remove('hidden');
      btn.classList.remove('hidden');
      text.textContent = payload.message || 'พร้อมติดตั้งอัปเดตใหม่แล้ว';
    } else if (payload.state === 'latest') {
      showToast(payload.message);
      banner.classList.add('hidden');
    } else {
      banner.classList.add('hidden');
    }
  });

  appConfig = await window.launcherAPI.getConfig();
  settings = await window.launcherAPI.getSettings();
  const ver = await window.launcherAPI.getAppVersion();

  $('appVerBadge').textContent = `v${ver}`;
  $('tbTitle').textContent = appConfig.launcherName || 'RIFT LAUNCHER';
  $('launcherName').textContent = appConfig.launcherName || 'RIFT LAUNCHER';
  $('studioTag').textContent = appConfig.studioTag || 'MODDED SERVER EDITION';
  $('serverTitle').textContent = appConfig.serverName || 'My Modded Server';
  updateHeroBadges();

  if (!appConfig.allowOfflineDevLogin) {
    $('offlineBox').classList.add('hidden');
  }

  $('selectLoader').value = settings.modLoader || 'forge';
  $('inputLoaderVersion').value = settings.modLoaderVersion || 'latest';
  $('ramSlider').min = appConfig.minRamGb || 2;
  $('ramSlider').max = appConfig.maxRamGb || 16;
  $('ramSlider').value = settings.ramGb;
  $('ramValue').textContent = `${settings.ramGb} GB`;
  $('inputJavaPath').value = settings.javaPath || '';
  $('inputManifestUrl').value = settings.manifestUrl || '';
  $('inputServerIp').value = settings.serverIp || '';
  $('inputServerPort').value = settings.serverPort || 25565;
  $('inputMcVersion').value = settings.minecraftVersion || '1.20.1';
  $('chkAutoSync').checked = Boolean(settings.autoSyncBeforeLaunch);
  $('chkAutoJoin').checked = Boolean(settings.autoJoinServer);

  renderNews(appConfig.news);
  renderProfile(await window.launcherAPI.getAuthState());
  refreshLocalMods();
  refreshPing();

  if (settings.autoSyncBeforeLaunch && settings.manifestUrl) {
    (async () => {
      const btn = $('btnPlay');
      const lbl = $('playBtnLabel');
      btn.disabled = true;
      lbl.textContent = 'กำลังซิงก์มอด...';
      const res = await window.launcherAPI.syncMods();
      btn.disabled = false;
      lbl.textContent = 'เข้าสู่เกม';
      if (res.ok && !res.skipped) {
        refreshLocalMods();
        if (res.downloaded > 0 || res.removed > 0) {
          showToast(`อัปเดตมอดอัตโนมัติแล้ว (โหลด ${res.downloaded}, ลบ ${res.removed})`);
        }
      } else if (!res.ok) {
        showToast(`ซิงก์มอดไม่สำเร็จ: ${res.error}`);
      }
    })();
  }

  $('btnCopyIp').addEventListener('click', async () => {
    await navigator.clipboard.writeText(`${settings.serverIp}:${settings.serverPort}`);
    showToast('คัดลอก IP เซิร์ฟเวอร์แล้ว');
  });

  $('ramSlider').addEventListener('input', (e) => {
    $('ramValue').textContent = `${e.target.value} GB`;
  });

  $('btnRefreshPing').addEventListener('click', refreshPing);

  $('btnMsLogin').addEventListener('click', async () => {
    const btn = $('btnMsLogin');
    btn.disabled = true;
    btn.textContent = 'กำลังเปิดหน้าล็อกอิน...';
    const res = await window.launcherAPI.loginMicrosoft();
    btn.disabled = false;
    btn.textContent = 'เข้าสู่ระบบ Microsoft';
    if (res.ok) {
      renderProfile(res.profile);
      showToast(`เข้าสู่ระบบสำเร็จ: ${res.profile.name}`);
    } else {
      showToast(`ล็อกอินไม่สำเร็จ: ${res.error}`);
    }
  });

  $('btnOfflineLogin').addEventListener('click', async () => {
    const res = await window.launcherAPI.loginOffline($('offlineName').value);
    if (res.ok) {
      renderProfile(res.profile);
      showToast(`เข้าสู่ระบบโหมดทดสอบ: ${res.profile.name}`);
    } else {
      showToast(res.error);
    }
  });

  $('btnLogout').addEventListener('click', async () => {
    await window.launcherAPI.logout();
    renderProfile(null);
    showToast('ออกจากระบบแล้ว');
  });

  $('btnBrowseJava').addEventListener('click', async () => {
    const picked = await window.launcherAPI.selectJavaPath();
    if (picked) $('inputJavaPath').value = picked;
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    settings = await window.launcherAPI.saveSettings({
      modLoader: $('selectLoader').value,
      modLoaderVersion: $('inputLoaderVersion').value.trim() || 'latest',
      ramGb: Number($('ramSlider').value),
      javaPath: $('inputJavaPath').value.trim(),
      manifestUrl: $('inputManifestUrl').value.trim(),
      serverIp: $('inputServerIp').value.trim(),
      serverPort: Number($('inputServerPort').value) || 25565,
      minecraftVersion: $('inputMcVersion').value.trim() || '1.20.1',
      autoSyncBeforeLaunch: $('chkAutoSync').checked,
      autoJoinServer: $('chkAutoJoin').checked
    });
    updateHeroBadges();
    showToast('บันทึกการตั้งค่าแล้ว');
    refreshPing();
  });

  $('btnRepairInstance').addEventListener('click', async () => {
    await window.launcherAPI.repairInstance();
    showToast('ล้างแคชไฟล์ระบบแล้ว กดเข้าสู่เกมเพื่อติดตั้งใหม่ได้เลย');
  });
  $('btnOpenFolder').addEventListener('click', () => window.launcherAPI.openInstanceFolder());
  $('btnOpenModsFolder').addEventListener('click', () => window.launcherAPI.openModsFolder());

  $('btnAddMods').addEventListener('click', async () => {
    const res = await window.launcherAPI.addLocalModsDialog();
    if (res.added > 0) {
      showToast(`เพิ่มมอดแล้ว ${res.added} ไฟล์`);
      refreshLocalMods();
    }
  });

  $('btnSyncMods').addEventListener('click', async () => {
    const res = await window.launcherAPI.syncMods();
    if (res.ok) {
      showToast(res.skipped ? 'ยังไม่ได้ใส่ลิงก์ Manifest' : `ซิงก์เสร็จสิ้น (โหลด ${res.downloaded}, ลบ ${res.removed})`);
      refreshLocalMods();
    } else {
      showToast(`ซิงก์ไม่สำเร็จ: ${res.error}`);
    }
  });

  $('btnPlay').addEventListener('click', async () => {
    const res = await window.launcherAPI.launchGame();
    if (!res.ok) showToast(res.error);
  });

  $('btnClearLogs').addEventListener('click', () => {
    $('logOutput').textContent = '';
  });

  window.launcherAPI.onLog((msg) => appendLog(msg));
  window.launcherAPI.onProgress(({ percent, text }) => {
    $('progressText').textContent = text || '';
    $('progressPct').textContent = `${percent || 0}%`;
    $('progressFill').style.width = `${percent || 0}%`;
  });
  window.launcherAPI.onGameState((state) => {
    const btn = $('btnPlay');
    const lbl = $('playBtnLabel');
    if (state === 'preparing') {
      btn.disabled = true;
      lbl.textContent = 'กำลังเตรียมเกม...';
    } else if (state === 'running') {
      btn.disabled = true;
      lbl.textContent = 'กำลังเล่นเกม';
    } else {
      btn.disabled = false;
      lbl.textContent = 'เข้าสู่เกม';
    }
  });
}

init();
