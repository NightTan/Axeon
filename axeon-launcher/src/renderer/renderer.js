const $ = (id) => document.getElementById(id);

let appConfig = {};
let settings = {};
let ramInfo = { totalRamGb: 16, recommendedRamGb: 8, maxSafeRamGb: 14 };
let lastCrashLog = '';
let skinViewer = null;
let customHdSkinUrl = null;
let activeLightboxFile = '';
let pingHistory = [42, 38, 45, 41, 44, 39, 43, 40, 46, 42, 39, 41];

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

function switchTab(tabName) {
  document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  if (tabName === 'screenshots') refreshScreenshots();
}

// LaunchBar: 4-step progress tracker
function setLaunchStep(stepNum) {
  document.querySelectorAll('.lb-step').forEach((el) => {
    const n = Number(el.dataset.step);
    el.classList.toggle('done', n < stepNum);
    el.classList.toggle('active', n === stepNum);
  });
}

// LaunchBar: 3-state Play Button (preparing / ready / running)
function setPlayButtonState(state) {
  const btn = $('btnPlay');
  const icon = $('playBtnIcon');
  const label = $('playBtnLabel');
  btn.classList.remove('state-ready', 'state-preparing', 'state-running');

  if (state === 'preparing') {
    btn.disabled = true;
    btn.classList.add('state-preparing');
    icon.innerHTML = '<span class="spin-icon"></span>';
    label.textContent = 'กำลังเตรียมไฟล์';
  } else if (state === 'running') {
    btn.disabled = true;
    btn.classList.add('state-running');
    icon.innerHTML = '<span class="pulse-dot online"></span>';
    label.textContent = 'กำลังเล่นอยู่';
  } else {
    btn.disabled = false;
    btn.classList.add('state-ready');
    icon.textContent = '▶';
    label.textContent = 'เข้าสู่เกม';
  }
}

function updateRamSelectors() {
  $('sbRam').textContent = `แรม ${settings.ramGb} GB`;
  $('ramValue').textContent = `${settings.ramGb} GB`;
  $('ramSlider').value = settings.ramGb;
  document.querySelectorAll('.ram-opt').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.ram) === Number(settings.ramGb));
  });
  const ratio = settings.ramGb / Math.max(ramInfo.totalRamGb, 1);
  const warn = $('ramWarning');
  if (ratio > 0.75) {
    warn.textContent = `คำเตือน: ตั้งแรมเกิน 75% ของเครื่อง (${ramInfo.totalRamGb} GB) แนะนำ ${ramInfo.recommendedRamGb} GB`;
    warn.style.color = '#FBBF24';
  } else {
    warn.textContent = `เหมาะสำหรับเครื่องคุณ (แนะนำ ${ramInfo.recommendedRamGb} GB)`;
    warn.style.color = '';
  }
}

function updateHeroBadges() {
  $('serverAddressText').textContent = `${settings.serverIp}:${settings.serverPort}`;
  $('sbServer').textContent = `เซิร์ฟเวอร์: ${settings.serverIp}`;
  $('versionPill').textContent = `MC ${settings.minecraftVersion}`;
  const loaderLabel = (settings.modLoader || 'forge').replace(/^./, (c) => c.toUpperCase());
  $('loaderPill').textContent = `${loaderLabel} ${settings.modLoaderVersion || '47.4.10'}`;
}

function startEventCountdown() {
  const ev = appConfig.nextEvent;
  if (!ev || ev.enabled === false) {
    $('heroEventCard')?.classList.add('hidden');
    return;
  }
  $('eventKicker').textContent = ev.label || 'อีเวนต์ถัดไป';
  $('eventTitle').textContent = ev.title || 'บอสโลก: Axeon Warden';
  $('eventSub').textContent = ev.location || 'วันนี้ 21:00 น. • โซน Spawn';

  const tick = () => {
    const now = new Date();
    const target = new Date(now);
    target.setHours(ev.dailyHour ?? 21, ev.dailyMinute ?? 0, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    const diff = Math.max(0, Math.floor((target - now) / 1000));
    const h = String(Math.floor(diff / 3600)).padStart(2, '0');
    const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
    const s = String(diff % 60).padStart(2, '0');
    $('eventTimer').textContent = `${h}:${m}:${s}`;
  };
  tick();
  setInterval(tick, 1000);
}

function renderProfile(profile) {
  if (!profile) {
    $('accountSignedOut').classList.remove('hidden');
    $('accountSignedIn').classList.add('hidden');
    $('topAvatar').classList.add('hidden');
    $('topAccountName').textContent = 'เข้าสู่ระบบ';
    $('skinPlayerName').textContent = 'AVASAN Player';
    if (!customHdSkinUrl) skinViewer?.loadPlayer('MHF_Steve');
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
  $('skinPlayerName').textContent = profile.name;
  if (customHdSkinUrl) skinViewer?.loadTextureUrl(customHdSkinUrl);
  else skinViewer?.loadPlayer(profile.name);
}

function renderPingBars() {
  const wrap = $('pingBars');
  if (!wrap) return;
  const maxMs = Math.max(120, ...pingHistory);
  wrap.innerHTML = pingHistory
    .map((ms) => {
      const pct = Math.max(18, Math.min(100, Math.round((ms / maxMs) * 100)));
      return `<div class="ping-bar" style="height:${pct}%" title="${ms} ms"></div>`;
    })
    .join('');
}

function renderOnlinePlayers(totalOnline, sample) {
  $('prCount').textContent = String(totalOnline || 0);
  const list = $('onlinePlayersList');
  list.innerHTML = '';
  if (!sample.length) {
    list.innerHTML = `<div class="muted small">${totalOnline > 0 ? `มีผู้เล่นออนไลน์ ${totalOnline} คน` : 'ยังไม่มีผู้เล่นออนไลน์ตอนนี้'}</div>`;
    return;
  }
  for (const p of sample) {
    const row = document.createElement('div');
    row.className = 'online-row';
    row.innerHTML = `
      <img src="https://mc-heads.net/avatar/${encodeURIComponent(p.name)}/48" alt="${p.name}" />
      <div>
        <div class="online-name">${p.name}</div>
        <div class="online-sub">กำลังเล่นอยู่ในเซิร์ฟ</div>
      </div>
    `;
    list.appendChild(row);
  }
}

async function refreshPing() {
  const res = await window.launcherAPI.pingServer(settings.serverIp, settings.serverPort);
  const dot = $('statusDot');
  if (res.online) {
    dot.classList.add('online');
    $('statusText').textContent = 'ออนไลน์';
    $('tbPingText').textContent = `ปิง ${res.latency}ms`;
    $('playersText').textContent = `${res.playersOnline}/${res.playersMax} คน`;
    $('serverHealthTag').textContent = res.latency < 120 ? 'ปกติ' : 'ปิงสูงเล็กน้อย';
    $('cardStatusVal').textContent = 'ออนไลน์';
    $('cardStatusVal').style.color = '#34D399';
    $('cardPingVal').textContent = `${res.latency}ms`;
    $('cardPlayersVal').textContent = `${res.playersOnline}/${res.playersMax}`;
    pingHistory.push(res.latency);
    if (pingHistory.length > 14) pingHistory.shift();
    renderPingBars();
    renderOnlinePlayers(res.playersOnline, res.playersSample || []);
  } else {
    dot.classList.remove('online');
    $('statusText').textContent = 'ออฟไลน์';
    $('tbPingText').textContent = 'ปิง - ms';
    $('playersText').textContent = '0/60 คน';
    $('serverHealthTag').textContent = 'ออฟไลน์';
    $('cardStatusVal').textContent = 'ออฟไลน์';
    $('cardStatusVal').style.color = '#F43F5E';
    $('cardPingVal').textContent = '- ms';
    $('cardPlayersVal').textContent = '0/60';
    renderOnlinePlayers(0, []);
  }
}

function renderNews(items) {
  const wrap = $('newsList');
  wrap.innerHTML = '';
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    wrap.innerHTML = '<div class="news-item"><div class="news-body"><p class="muted">ยังไม่มีประกาศใหม่จากเซิร์ฟเวอร์</p></div></div>';
    return;
  }
  for (const n of list) {
    const tag = String(n.tag || 'ประกาศ');
    let badgeCls = '';
    if (/อีเวนต์|event/i.test(tag)) badgeCls = 'badge-event';
    else if (/ปิด|ปรับปรุง|maint/i.test(tag)) badgeCls = 'badge-maint';
    const item = document.createElement('article');
    item.className = 'news-item';
    item.innerHTML = `
      <div class="news-badge ${badgeCls}">${tag}</div>
      <div class="news-body">
        <h3>${n.title || ''}</h3>
        <p>${n.body || ''}</p>
        <div class="news-date">${n.date || ''}</div>
      </div>
    `;
    wrap.appendChild(item);
  }
}

async function runModSyncUI() {
  setPlayButtonState('preparing');
  setLaunchStep(1);
  $('progressFill').style.width = '15%';
  $('progressPct').textContent = '15%';
  $('progressText').textContent = 'กำลังตรวจไฟล์มอดและอัปเดตจากเซิร์ฟเวอร์...';

  const res = await window.launcherAPI.syncMods();
  setPlayButtonState('ready');

  if (res.ok && !res.skipped) {
    setLaunchStep(4);
    $('progressFill').style.width = '100%';
    $('progressPct').textContent = '100%';
    $('progressText').textContent = 'ซิงก์มอดและ Config เสร็จสมบูรณ์ • พร้อมเข้าเล่น';
    const timeStr = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
    $('heroPackPill').textContent = `Modpack • ${res.total} ไฟล์`;
    $('modpackMeta').innerHTML = `ไฟล์แพ็กทั้งหมด ${res.total} ไฟล์ • อัปเดต ${res.downloaded} รายการ<br/>ซิงก์ล่าสุดเวลา ${timeStr} น.`;
    if (Array.isArray(res.remoteNews)) renderNews(res.remoteNews);
    if (res.maintenance && res.maintenance.enabled) {
      $('maintenanceText').textContent = res.maintenance.message || 'เซิร์ฟเวอร์กำลังปิดปรับปรุงชั่วคราว';
      $('maintenanceBanner').classList.remove('hidden');
    } else {
      $('maintenanceBanner').classList.add('hidden');
    }
    if (res.downloaded > 0 || res.removed > 0) {
      showToast(`อัปเดตแพ็กเกมแล้ว (โหลด ${res.downloaded}, ลบ ${res.removed})`);
    }
  } else if (!res.ok) {
    $('progressText').textContent = `ซิงก์ไม่สำเร็จ: ${res.error}`;
    showToast(`ซิงก์ไม่สำเร็จ: ${res.error}`);
  }
}

async function refreshScreenshots() {
  const grid = $('screenshotsGrid');
  if (!grid) return;
  const items = await window.launcherAPI.listScreenshots();
  grid.innerHTML = '';
  if (!items.length) {
    grid.innerHTML = '<div class="panel-card"><p class="muted">ยังไม่มีภาพถ่ายในเกม — กดปุ่ม F2 ระหว่างเล่นเพื่อถ่ายภาพแล้วจะมาโผล่ที่นี่อัตโนมัติ</p></div>';
    return;
  }
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'ss-card';
    card.innerHTML = `
      <img class="ss-thumb" src="${item.fileUrl}" alt="${item.name}" />
      <div class="ss-foot">
        <span class="ss-name">${item.name}</span>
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


function renderDiscordStatus(st) {
  if (!st) return;
  const badge = $('discordStatusBadge');
  const detail = $('discordStatusDetail');
  const sb = $('sbDiscord');

  let color = 'var(--event)';
  let bg = 'rgba(251, 191, 36, 0.12)';
  let border = 'rgba(251, 191, 36, 0.35)';
  if (st.state === 'connected') {
    color = 'var(--accent)';
    bg = 'rgba(45, 212, 191, 0.14)';
    border = 'rgba(45, 212, 191, 0.38)';
  } else if (st.state === 'error' || st.state === 'no_discord' || st.state === 'admin_mismatch') {
    color = 'var(--danger)';
    bg = 'rgba(248, 113, 113, 0.12)';
    border = 'rgba(248, 113, 113, 0.35)';
  }

  if (badge) {
    badge.textContent = st.connectedUser ? `เชื่อมต่อแล้ว (${st.connectedUser})` : (st.label || 'กำลังตรวจสอบ');
    badge.style.color = color;
    badge.style.background = bg;
    badge.style.borderColor = border;
  }
  if (detail) {
    detail.textContent = st.detail || '';
  }
  if (sb) {
    sb.textContent = `Discord: ${st.label || 'กำลังเช็ก...'}`;
    sb.style.color = color;
  }
}

async function init() {
  renderPingBars();

  document.querySelectorAll('.nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btnMinimize').addEventListener('click', () => window.launcherAPI.minimizeWindow());
  $('btnClose').addEventListener('click', () => window.launcherAPI.closeWindow());
  $('hudServerPill').addEventListener('click', refreshPing);
  $('btnRefreshPing').addEventListener('click', refreshPing);
  $('btnOpenLogsBar').addEventListener('click', () => switchTab('logs'));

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
    if (Array.isArray(news)) renderNews(news);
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
  $('sbVersion').textContent = `Launcher v${ver} • ล่าสุด`;
  $('tbTitle').textContent = appConfig.gameWindowTitle || 'Avasan Project';
  $('serverTitle').textContent = appConfig.serverName || 'AVASAN — AXEON SS2';
  if (appConfig.seasonLabel) $('heroSeason').textContent = appConfig.seasonLabel;

  $('ramSlider').min = appConfig.minRamGb || 2;
  $('ramSlider').max = Math.max(16, ramInfo.maxSafeRamGb);
  $('ramSystemHint').textContent = `(เครื่องคุณ ${ramInfo.totalRamGb} GB • แนะนำ ${ramInfo.recommendedRamGb} GB)`;
  $('inputJavaPath').value = settings.javaPath || '';
  $('chkAutoJoin').checked = Boolean(settings.autoJoinServer);

  updateHeroBadges();
  updateRamSelectors();
  startEventCountdown();
  renderNews(appConfig.news);

  // Quick RAM 8 / 12 / 16 GB buttons
  document.querySelectorAll('.ram-opt').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextRam = Number(btn.dataset.ram);
      settings = await window.launcherAPI.saveSettings({ ramGb: nextRam });
      updateRamSelectors();
      showToast(`ตั้งค่าแรมให้เกมเป็น ${nextRam} GB แล้ว`);
    });
  });

  $('ramSlider').addEventListener('input', (e) => {
    settings.ramGb = Number(e.target.value);
    updateRamSelectors();
  });

  // 3D HD Skin Viewer
  customHdSkinUrl = await window.launcherAPI.getHdSkin();
  if ($('skinCanvas') && window.AxeonSkin3D) {
    skinViewer = new window.AxeonSkin3D($('skinCanvas'), $('skinFallback'));
    if (customHdSkinUrl) {
      skinViewer.loadTextureUrl(customHdSkinUrl);
      $('btnResetHdSkin').classList.remove('hidden');
    } else {
      skinViewer.loadPlayer('MHF_Steve');
    }
  }
  $('btnPickHdSkin').addEventListener('click', async () => {
    const res = await window.launcherAPI.pickHdSkin();
    if (res.ok && res.fileUrl) {
      customHdSkinUrl = res.fileUrl;
      skinViewer?.loadTextureUrl(customHdSkinUrl);
      $('btnResetHdSkin').classList.remove('hidden');
      showToast('โหลดสกิน HD เรียบร้อยแล้ว!');
    }
  });
  $('btnResetHdSkin').addEventListener('click', async () => {
    await window.launcherAPI.clearHdSkin();
    customHdSkinUrl = null;
    $('btnResetHdSkin').classList.add('hidden');
    const auth = await window.launcherAPI.getAuthState();
    skinViewer?.loadPlayer(auth?.name || 'MHF_Steve');
    showToast('กลับไปใช้สกินบัญชีหลักแล้ว');
  });
  $('btnToggleWalk').addEventListener('click', () => {
    if (!skinViewer) return;
    const isWalking = skinViewer.toggleWalk();
    $('btnToggleWalk').textContent = isWalking ? 'ท่าเดิน' : 'ท่ายืน';
  });

  // QuickLinks & Discord
  const openDiscord = () => {
    const url = settings?.remoteDiscordRpc?.buttonUrl || appConfig?.discordRpc?.buttonUrl || appConfig?.quickLinks?.discordUrl;
    if (url) window.launcherAPI.openExternal(url);
    else showToast('ยังไม่ได้ใส่ลิงก์ Discord ใน launcher.config.json');
  };
  $('btnSideDiscord').addEventListener('click', openDiscord);
  $('qlWebsite').addEventListener('click', () => {
    const url = appConfig?.quickLinks?.websiteUrl || 'https://github.com/NightTan/Axeon';
    window.launcherAPI.openExternal(url);
  });
  $('qlRules').addEventListener('click', () => {
    showToast('กฎเซิร์ฟ: ห้ามใช้โปร/X-Ray • เคารพผู้เล่นอื่น • ห้ามทำลายของผู้อื่น');
  });
  $('qlBackup').addEventListener('click', async () => {
    const res = await window.launcherAPI.backupOptions();
    showToast(res.ok ? `สำรองปุ่มกดแล้ว (${res.count} ไฟล์)` : 'ยังไม่มีไฟล์ options.txt ในเครื่อง');
  });
  $('qlReport').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('logOutput').textContent || 'ยังไม่มีบันทึก Log');
    showToast('คัดลอก Log ล่าสุดแล้ว ส่งแจ้งปัญหาให้แอดมินใน Discord ได้เลย');
  });

  // Auth
  if (!appConfig.allowOfflineDevLogin) $('offlineBox').classList.add('hidden');
  renderProfile(await window.launcherAPI.getAuthState());
  (async () => {
    const restored = await window.launcherAPI.tryRestoreAuth();
    if (restored.ok && restored.profile) renderProfile(restored.profile);
  })();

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

  // Copy IP, Sync, Repair, Settings
  $('btnCopyIp').addEventListener('click', async () => {
    await navigator.clipboard.writeText(`${settings.serverIp}:${settings.serverPort}`);
    showToast('คัดลอก IP เซิร์ฟเวอร์แล้ว');
  });
  $('btnSyncNow').addEventListener('click', runModSyncUI);
  $('btnRefreshNews').addEventListener('click', runModSyncUI);
  const openGameFolder = async () => {
    await window.launcherAPI.openInstanceFolder();
    showToast('เปิดโฟลเดอร์เกมแล้ว (ซ่อนโฟลเดอร์มอดอัตโนมัติ)');
  };
  if ($('btnOpenGameFolderCard')) $('btnOpenGameFolderCard').addEventListener('click', openGameFolder);
  if ($('btnOpenGameFolder')) $('btnOpenGameFolder').addEventListener('click', openGameFolder);
  if ($('btnQuickRepair')) {
    $('btnQuickRepair').addEventListener('click', async () => {
      await window.launcherAPI.repairInstance();
      showToast('สำรองปุ่มกดและล้างแคชไฟล์ระบบแล้ว กดเข้าสู่เกมได้เลย');
    });
  }
  $('btnRepairInstance').addEventListener('click', async () => {
    await window.launcherAPI.repairInstance();
    showToast('สำรองปุ่มกดและล้างแคชไฟล์ระบบแล้ว กดเข้าสู่เกมได้เลย');
  });
  $('btnBackupOptions').addEventListener('click', async () => {
    const res = await window.launcherAPI.backupOptions();
    showToast(res.ok ? `สำรองปุ่มกดแล้ว (${res.count} ไฟล์)` : 'ยังไม่มีไฟล์ options.txt ในเครื่อง');
  });
  $('btnRestoreOptions').addEventListener('click', async () => {
    const res = await window.launcherAPI.restoreOptions();
    showToast(res.ok ? `คืนค่าปุ่มกดและการตั้งค่าแล้ว (${res.count} ไฟล์)` : 'ยังไม่พบไฟล์สำรองในเครื่อง');
  });
  if ($('btnImportVanillaOptions')) {
    $('btnImportVanillaOptions').addEventListener('click', async () => {
      const res = await window.launcherAPI.importVanillaOptions();
      showToast(res.ok ? `นำเข้าปุ่มกดและการตั้งค่าจาก .minecraft แล้ว (${res.count} ไฟล์)` : 'ไม่พบไฟล์ options.txt ใน .minecraft เดิม');
    });
  }
  $('btnBrowseJava').addEventListener('click', async () => {
    const picked = await window.launcherAPI.selectJavaPath();
    if (picked) $('inputJavaPath').value = picked;
  });
  $('btnSaveSettings').addEventListener('click', async () => {
    settings = await window.launcherAPI.saveSettings({
      ramGb: Number($('ramSlider').value),
      javaPath: $('inputJavaPath').value.trim(),
      autoJoinServer: $('chkAutoJoin').checked
    });
    updateRamSelectors();
    showToast('บันทึกการตั้งค่าแล้ว');
  });

  // Screenshots
  $('btnRefreshScreenshots').addEventListener('click', refreshScreenshots);
  $('btnCloseSsModal').addEventListener('click', () => $('ssModal').classList.add('hidden'));
  $('ssModal').addEventListener('click', (e) => {
    if (e.target === $('ssModal')) $('ssModal').classList.add('hidden');
  });
  $('btnCopySsModal').addEventListener('click', async () => {
    if (!activeLightboxFile) return;
    const res = await window.launcherAPI.copyScreenshotImage(activeLightboxFile);
    showToast(res.ok ? 'คัดลอกรูปแล้ว กด Ctrl+V วางใน Discord ได้เลย!' : 'คัดลอกรูปไม่สำเร็จ');
  });

  // Logs
  $('btnCopyAllLogs').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('logOutput').textContent);
    showToast('คัดลอก Log ทั้งหมดแล้ว');
  });
  $('btnClearLogs').addEventListener('click', () => { $('logOutput').textContent = ''; });

  // Launch Game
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

  // Progress & Game State Listeners
  window.launcherAPI.onLog((msg) => appendLog(msg));
  window.launcherAPI.onProgress(({ stage, percent, text }) => {
    $('progressText').textContent = text || '';
    $('progressPct').textContent = `${percent || 0}%`;
    $('progressFill').style.width = `${percent || 0}%`;
    if (stage === 'sync') setLaunchStep(percent < 15 ? 1 : percent < 85 ? 2 : 3);
    else if (stage === 'java' || stage === 'loader' || stage === 'download') setLaunchStep(2);
    else if (stage === 'launch') setLaunchStep(3);
    else if (stage === 'idle') setLaunchStep(4);
  });
  window.launcherAPI.onGameState((state) => {
    if (state === 'preparing') setPlayButtonState('preparing');
    else if (state === 'running') {
      setPlayButtonState('running');
      setLaunchStep(4);
    } else {
      setPlayButtonState('ready');
    }
  });


  // Discord Rich Presence UI & Live Status
  if ($('sbDiscord')) {
    $('sbDiscord').addEventListener('click', async () => {
      const st = await window.launcherAPI.reconnectDiscord();
      renderDiscordStatus(st);
      showToast(st.state === 'connected' ? 'เชื่อมต่อสถานะ Discord แล้ว' : (st.detail || 'กำลังลองเชื่อมต่อ Discord ใหม่...'));
    });
  }
  if ($('btnOpenDiscordPortal')) {
    $('btnOpenDiscordPortal').addEventListener('click', () => {
      window.launcherAPI.openExternal('https://discord.com/developers/applications');
    });
  }
  if ($('btnConnectDiscord')) {
    $('btnConnectDiscord').addEventListener('click', async () => {
      const clientId = $('inputDiscordClientId').value.trim();
      const buttonUrl = $('inputDiscordUrl').value.trim();
      const st = await window.launcherAPI.updateDiscordConfig({ clientId, buttonUrl });
      settings = await window.launcherAPI.getSettings();
      renderDiscordStatus(st);
      showToast(clientId ? 'บันทึกและกำลังเชื่อมต่อ Discord...' : 'ล้างค่า Application ID แล้ว');
    });
  }
  window.launcherAPI.onDiscordStatus((st) => renderDiscordStatus(st));
  window.launcherAPI.getDiscordStatus().then(renderDiscordStatus).catch(() => {});

  // Initial Ping + Auto-Sync
  refreshPing();
  setInterval(refreshPing, 40000);
  if (settings.autoSyncBeforeLaunch && settings.manifestUrl) {
    runModSyncUI();
  }
}

init();
