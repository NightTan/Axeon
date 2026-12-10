const $ = (id) => document.getElementById(id);

let appConfig = {};
let settings = {};
let ramInfo = { totalRamGb: 16, recommendedRamGb: 8, maxSafeRamGb: 14 };
let lastCrashLog = '';
let skinViewer = null;
let activeLightboxFile = '';
let customHdSkinUrl = null;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}

function appendLog(line) {
  const box = $('logOutput');
  const time = new Date().toLocaleTimeString('th-TH', { hour12: false });
  box.textContent += `[${time}] ${line}\n`;
  box.scrollTop = box.scrollHeight;
}

function updateClock() {
  const now = new Date();
  $('hudClock').textContent = now.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function switchTab(tabName) {
  document.querySelectorAll('.rail-btn[data-tab], .sub-tab[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  if (tabName === 'mods') refreshLocalMods();
  if (tabName === 'screenshots') refreshScreenshots();
}

function updateHeroBadges() {
  $('serverAddressText').textContent = `${settings.serverIp}:${settings.serverPort}`;
  $('versionPill').textContent = `MC ${settings.minecraftVersion}`;
  const loaderLabel = (settings.modLoader || 'vanilla').toUpperCase();
  const loaderVer = settings.modLoader === 'vanilla' ? '' : ` ${settings.modLoaderVersion || 'latest'}`;
  $('loaderPill').textContent = `${loaderLabel}${loaderVer}`;
  $('ramPill').textContent = `${settings.ramGb} GB`;
}

function updateRamWarning(val) {
  const warn = $('ramWarning');
  const ratio = val / Math.max(ramInfo.totalRamGb, 1);
  if (ratio > 0.75) {
    warn.textContent = `คำเตือน: ตั้ง RAM เกิน 75% ของเครื่อง (${ramInfo.totalRamGb} GB) อาจทำให้เครื่องค้างได้ แนะนำ ${ramInfo.recommendedRamGb} GB`;
    warn.style.color = '#fbbf24';
  } else {
    warn.textContent = `เหมาะสำหรับเครื่องคุณ (แนะนำ ${ramInfo.recommendedRamGb} GB สำหรับมอดแพ็กนี้)`;
    warn.style.color = '';
  }
}

function renderProfile(profile) {
  if (!profile) {
    $('accountSignedOut').classList.remove('hidden');
    $('accountSignedIn').classList.add('hidden');
    $('topAvatar').classList.add('hidden');
    $('topAccountName').textContent = 'เข้าสู่ระบบ';
    $('stripAccountHint').textContent = 'คลิก "เข้าสู่ระบบ" มุมขวาบนเพื่อเริ่มเล่น';
    if ($('skinPlayerName')) $('skinPlayerName').textContent = 'AVASAN Player';
    skinViewer?.loadPlayer('MHF_Steve');
    return;
  }
  const avatarUrl = `https://mc-heads.net/avatar/${encodeURIComponent(profile.name)}/64`;
  $('accountSignedOut').classList.add('hidden');
  $('accountSignedIn').classList.remove('hidden');
  $('playerName').textContent = profile.name;
  $('playerType').textContent = profile.type === 'microsoft' ? 'Microsoft Account' : 'Offline Dev Mode';
  $('playerAvatar').src = avatarUrl;
  $('topAvatar').src = avatarUrl;
  $('topAvatar').classList.remove('hidden');
  $('topAccountName').textContent = profile.name;
  $('stripAccountHint').textContent = `เข้าสู่ระบบในชื่อ ${profile.name}`;
  if ($('skinPlayerName')) $('skinPlayerName').textContent = profile.name;
  if (customHdSkinUrl) skinViewer?.loadTextureUrl(customHdSkinUrl);
  else skinViewer?.loadPlayer(profile.name);
}

async function refreshPing() {
  $('statusText').textContent = 'กำลังเช็ค...';
  const res = await window.launcherAPI.pingServer(settings.serverIp, settings.serverPort);
  const dot = $('statusDot');
  if (res.online) {
    dot.classList.remove('offline');
    dot.classList.add('online');
    $('statusText').textContent = `ออนไลน์ ${res.latency}ms`;
    $('playersText').textContent = `${res.playersOnline}/${res.playersMax} คน`;
    renderOnlinePlayers(res.playersOnline, res.playersSample || []);
  } else {
    dot.classList.remove('online');
    dot.classList.add('offline');
    $('statusText').textContent = 'ออฟไลน์';
    $('playersText').textContent = '0/0 คน';
    renderOnlinePlayers(0, []);
  }
}


function renderOnlinePlayers(totalOnline, sample) {
  const cnt = $('prCount');
  const list = $('onlinePlayersList');
  if (cnt) cnt.textContent = String(totalOnline || 0);
  if (!list) return;
  list.innerHTML = '';
  if (!sample.length) {
    list.innerHTML = `<div class="pr-empty" title="${totalOnline > 0 ? `ออนไลน์ ${totalOnline} คน` : 'ไม่มีผู้เล่นออนไลน์'}">${totalOnline > 0 ? `${totalOnline}` : '—'}</div>`;
    return;
  }
  for (const p of sample) {
    const item = document.createElement('div');
    item.className = 'pr-item';
    item.title = p.name;
    item.innerHTML = `
      <img src="https://mc-heads.net/avatar/${encodeURIComponent(p.name)}/48" alt="${p.name}" />
      <span class="pr-name">${p.name}</span>
    `;
    list.appendChild(item);
  }
}

async function refreshScreenshots() {
  const grid = $('screenshotsGrid');
  if (!grid) return;
  const items = await window.launcherAPI.listScreenshots();
  grid.innerHTML = '';
  if (!items.length) {
    grid.innerHTML = '<div class="news-card"><p class="muted">ยังไม่มีภาพถ่ายในเกม — กดปุ่ม F2 ระหว่างเล่น Minecraft เพื่อถ่ายภาพแล้วจะมาโผล่ที่นี่อัตโนมัติ</p></div>';
    return;
  }
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'ss-card';
    card.innerHTML = `
      <img class="ss-thumb" src="${item.fileUrl}" alt="${item.name}" />
      <div class="ss-foot">
        <span class="ss-name" title="${item.name}">${item.name}</span>
        <div class="btn-group">
          <button class="btn btn-accent btn-xs btn-copy-ss">คัดลอก</button>
          <button class="btn btn-danger btn-xs btn-del-ss">ลบ</button>
        </div>
      </div>
    `;
    card.querySelector('.ss-thumb').addEventListener('click', () => {
      activeLightboxFile = item.name;
      $('ssPreviewImg').src = item.fileUrl;
      $('ssPreviewName').textContent = `${item.name} (${item.sizeKb} KB)`;
      $('ssModal').classList.remove('hidden');
    });
    card.querySelector('.btn-copy-ss').addEventListener('click', async () => {
      const res = await window.launcherAPI.copyScreenshotImage(item.name);
      showToast(res.ok ? 'คัดลอกรูปแล้ว กด Ctrl+V วางใน Discord ได้เลย!' : 'คัดลอกรูปไม่สำเร็จ');
    });
    card.querySelector('.btn-del-ss').addEventListener('click', async () => {
      await window.launcherAPI.deleteScreenshot(item.name);
      showToast(`ลบภาพ ${item.name} แล้ว`);
      refreshScreenshots();
    });
    grid.appendChild(card);
  }
}

async function refreshLocalMods() {
  const mods = await window.launcherAPI.listLocalMods();
  if ($('modCountBadge')) $('modCountBadge').textContent = String(mods.filter((m) => m.enabled).length);
  const list = $('modsList');
  list.innerHTML = '';
  if (!mods.length) {
    list.innerHTML = '<div class="mod-row"><span class="muted">ยังไม่มีไฟล์มอดในโฟลเดอร์ mods — กด "ซิงก์จาก Manifest" หรือลากไฟล์ .jar มาวาง</span></div>';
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
        <button class="btn btn-ghost btn-xs btn-toggle">${m.enabled ? 'ปิด' : 'เปิด'}</button>
        <button class="btn btn-danger btn-xs btn-del">ลบ</button>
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
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    wrap.innerHTML = '<div class="news-card"><p class="muted">ยังไม่มีประกาศใหม่จากเซิร์ฟเวอร์</p></div>';
    return;
  }
  for (const n of list) {
    const card = document.createElement('article');
    card.className = 'news-card';
    card.innerHTML = `
      <div class="news-meta"><span>${n.tag || 'ประกาศ'}</span><span>${n.date || ''}</span></div>
      <h3>${n.title || ''}</h3>
      <p>${n.body || ''}</p>
    `;
    wrap.appendChild(card);
  }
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
  updateClock();
  setInterval(updateClock, 15000);
  bindDragAndDrop();

  document.querySelectorAll('.rail-btn[data-tab], .sub-tab[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btnMinimize').addEventListener('click', () => window.launcherAPI.minimizeWindow());
  $('btnClose').addEventListener('click', () => window.launcherAPI.closeWindow());
  $('btnQuickFolder')?.addEventListener('click', () => window.launcherAPI.openInstanceFolder());
  $('hudServerPill').addEventListener('click', refreshPing);

  // Account modal
  $('btnAccountChip').addEventListener('click', () => $('accountModal').classList.remove('hidden'));
  $('btnCloseAccountModal').addEventListener('click', () => $('accountModal').classList.add('hidden'));
  $('accountModal').addEventListener('click', (e) => {
    if (e.target === $('accountModal')) $('accountModal').classList.add('hidden');
  });

  $('btnCheckUpdate').addEventListener('click', async () => {
    const res = await window.launcherAPI.checkAppUpdate();
    if (!res.ok && res.message) showToast(res.message);
  });
  $('btnInstallUpdate').addEventListener('click', () => window.launcherAPI.installAppUpdate());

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

  window.launcherAPI.onRemoteMeta(({ news, maintenance }) => {
    if (Array.isArray(news) && news.length) renderNews(news);
    if (maintenance && maintenance.enabled) {
      $('maintenanceText').textContent = maintenance.message || 'เซิร์ฟเวอร์กำลังปิดปรับปรุงชั่วคราว';
      $('maintenanceBanner').classList.remove('hidden');
    } else {
      $('maintenanceBanner').classList.add('hidden');
    }
  });

  window.launcherAPI.onCrashReport((report) => {
    lastCrashLog = report.logExcerpt || $('logOutput').textContent;
    $('crashTitle').textContent = report.title || 'ตัวเกมปิดตัวลงผิดปกติ';
    $('crashAdvice').textContent = report.advice || '';
    $('crashBanner').classList.remove('hidden');
  });

  $('btnCopyCrashLog').addEventListener('click', async () => {
    await navigator.clipboard.writeText(lastCrashLog || $('logOutput').textContent);
    showToast('คัดลอก Log ส่งแอดมินแล้ว');
  });
  $('btnDismissCrash').addEventListener('click', () => $('crashBanner').classList.add('hidden'));

  appConfig = await window.launcherAPI.getConfig();
  settings = await window.launcherAPI.getSettings();
  ramInfo = await window.launcherAPI.getSystemRamInfo();
  const ver = await window.launcherAPI.getAppVersion();

  $('appVerBadge').textContent = `v${ver}`;
  $('tbTitle').textContent = appConfig.gameWindowTitle || 'AVASAN PROJECT';
  $('serverTitle').textContent = appConfig.serverName || 'AVASAN — AXEON SS2';
  updateHeroBadges();

  if (!appConfig.allowOfflineDevLogin) {
    $('offlineBox').classList.add('hidden');
  }

  $('selectLoader').value = settings.modLoader || 'forge';
  $('inputLoaderVersion').value = settings.modLoaderVersion || 'latest';
  $('ramSlider').min = appConfig.minRamGb || 2;
  $('ramSlider').max = Math.max(appConfig.maxRamGb || 16, ramInfo.maxSafeRamGb);
  $('ramSlider').value = settings.ramGb;
  $('ramValue').textContent = `${settings.ramGb} GB`;
  $('ramSystemHint').textContent = `(เครื่องคุณมี ${ramInfo.totalRamGb} GB • แนะนำ ${ramInfo.recommendedRamGb} GB)`;
  updateRamWarning(settings.ramGb);

  $('inputJavaPath').value = settings.javaPath || '';
  $('inputManifestUrl').value = settings.manifestUrl || '';
  $('inputServerIp').value = settings.serverIp || '';
  $('inputServerPort').value = settings.serverPort || 25565;
  $('inputMcVersion').value = settings.minecraftVersion || '1.20.1';
  $('chkAutoSync').checked = Boolean(settings.autoSyncBeforeLaunch);
  $('chkAutoJoin').checked = Boolean(settings.autoJoinServer);

  customHdSkinUrl = await window.launcherAPI.getHdSkin();
  if ($('skinCanvas') && window.AxeonSkin3D) {
    skinViewer = new window.AxeonSkin3D($('skinCanvas'), $('skinFallback'));
    if (customHdSkinUrl) skinViewer.loadTextureUrl(customHdSkinUrl);
    else skinViewer.loadPlayer('MHF_Steve');
  }
  $('btnPickHdSkin')?.addEventListener('click', async () => {
    const res = await window.launcherAPI.pickHdSkin();
    if (res.ok && res.fileUrl) {
      customHdSkinUrl = res.fileUrl;
      skinViewer?.loadTextureUrl(customHdSkinUrl);
      showToast('โหลดสกิน HD เรียบร้อยแล้ว!');
    }
  });
  $('btnToggleWalk')?.addEventListener('click', () => {
    if (!skinViewer) return;
    const isWalking = skinViewer.toggleWalk();
    $('btnToggleWalk').textContent = isWalking ? 'ท่าเดิน' : 'ท่ายืน';
  });
  $('btnRefreshScreenshots')?.addEventListener('click', refreshScreenshots);
  $('btnCloseSsModal')?.addEventListener('click', () => $('ssModal').classList.add('hidden'));
  $('ssModal')?.addEventListener('click', (e) => {
    if (e.target === $('ssModal')) $('ssModal').classList.add('hidden');
  });
  $('btnCopySsModal')?.addEventListener('click', async () => {
    if (!activeLightboxFile) return;
    const res = await window.launcherAPI.copyScreenshotImage(activeLightboxFile);
    showToast(res.ok ? 'คัดลอกรูปแล้ว กด Ctrl+V วางใน Discord ได้เลย!' : 'คัดลอกรูปไม่สำเร็จ');
  });
  setInterval(refreshPing, 45000);

  renderNews(appConfig.news);
  renderProfile(await window.launcherAPI.getAuthState());
  refreshLocalMods();
  refreshPing();

  // Auto-restore Microsoft Login silently on startup
  (async () => {
    const restored = await window.launcherAPI.tryRestoreAuth();
    if (restored.ok && restored.profile) {
      renderProfile(restored.profile);
    }
  })();

  // Auto-sync mods on startup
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
        if (Array.isArray(res.remoteNews)) renderNews(res.remoteNews);
        if (res.maintenance && res.maintenance.enabled) {
          $('maintenanceText').textContent = res.maintenance.message || 'เซิร์ฟเวอร์กำลังปิดปรับปรุงชั่วคราว';
          $('maintenanceBanner').classList.remove('hidden');
        } else {
          $('maintenanceBanner').classList.add('hidden');
        }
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
    const v = Number(e.target.value);
    $('ramValue').textContent = `${v} GB`;
    updateRamWarning(v);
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
      $('accountModal').classList.add('hidden');
      showToast(`เข้าสู่ระบบสำเร็จ: ${res.profile.name}`);
    } else {
      showToast(`ล็อกอินไม่สำเร็จ: ${res.error}`);
    }
  });

  $('btnOfflineLogin').addEventListener('click', async () => {
    const res = await window.launcherAPI.loginOffline($('offlineName').value);
    if (res.ok) {
      renderProfile(res.profile);
      $('accountModal').classList.add('hidden');
      showToast(`เข้าสู่ระบบโหมดทดสอบ: ${res.profile.name}`);
    } else {
      showToast(res.error);
    }
  });

  $('btnLogout').addEventListener('click', async () => {
    await window.launcherAPI.logout();
    renderProfile(null);
    $('accountModal').classList.add('hidden');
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

  $('btnBackupOptions').addEventListener('click', async () => {
    const res = await window.launcherAPI.backupOptions();
    showToast(res.ok ? `สำรองปุ่มกดและการตั้งค่าแล้ว (${res.count} ไฟล์)` : 'ยังไม่มีไฟล์ options.txt ในเครื่อง');
  });

  $('btnRestoreOptions').addEventListener('click', async () => {
    const res = await window.launcherAPI.restoreOptions();
    showToast(res.ok ? `คืนค่าปุ่มกดและการตั้งค่าแล้ว (${res.count} ไฟล์)` : 'ยังไม่พบไฟล์สำรองในเครื่อง');
  });

  $('btnRepairInstance').addEventListener('click', async () => {
    await window.launcherAPI.repairInstance();
    showToast('สำรองปุ่มกดและล้างแคชไฟล์ระบบแล้ว กดเข้าสู่เกมได้เลย');
  });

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
    $('crashBanner').classList.add('hidden');
    const auth = await window.launcherAPI.getAuthState();
    if (!auth) {
      $('accountModal').classList.remove('hidden');
      showToast('กรุณาเข้าสู่ระบบก่อนเริ่มเกม');
      return;
    }
    const res = await window.launcherAPI.launchGame();
    if (!res.ok) showToast(res.error);
  });

  $('btnCopyAllLogs').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('logOutput').textContent);
    showToast('คัดลอก Log ทั้งหมดแล้ว');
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
