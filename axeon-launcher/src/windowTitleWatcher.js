const { spawn } = require('child_process');

const POLL_MS = 1000;
const MAX_WATCH_MS = 90000;

/**
 * Renames the Minecraft window to `targetTitle`, then exits immediately.
 * - Polls once per second for at most 90 s.
 * - Exits as soon as the title is applied and confirmed, or when the game process exits.
 * - A Node-side hard timer kills PowerShell if it ever overruns (no orphan processes).
 *
 * @param {string} targetTitle
 * @param {{ pid?: number, onDone?: (result: { renamed: boolean, reason: string }) => void }} [opts]
 */
function startGameTitleWatcher(targetTitle, opts = {}) {
  const onDone = typeof opts.onDone === 'function' ? opts.onDone : () => {};
  const gamePid = Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : 0;

  if (process.platform !== 'win32' || !targetTitle) {
    setImmediate(() => onDone({ renamed: false, reason: 'unsupported' }));
    return { stop: () => {} };
  }

  const safeTitle = String(targetTitle).replace(/'/g, "''");
  const loops = Math.ceil(MAX_WATCH_MS / POLL_MS);
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinTitleHelper {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool SetWindowTextW(IntPtr hWnd, string lpString);
}
"@
$target = '${safeTitle}'
$gamePid = ${gamePid}
for ($i = 0; $i -lt ${loops}; $i++) {
  if ($gamePid -gt 0) {
    $procs = @(Get-Process -Id $gamePid -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) { Write-Output 'EXITED'; exit 0 }
  } else {
    $procs = @(Get-Process -Name javaw,java -ErrorAction SilentlyContinue)
  }
  foreach ($p in $procs) {
    if ($p.MainWindowHandle -eq [IntPtr]::Zero) { continue }
    if ($p.MainWindowTitle -eq $target) { Write-Output 'RENAMED'; exit 0 }
    if ($p.MainWindowTitle -like 'Minecraft*') {
      [WinTitleHelper]::SetWindowTextW($p.MainWindowHandle, $target) | Out-Null
    }
  }
  Start-Sleep -Milliseconds ${POLL_MS}
}
Write-Output 'TIMEOUT'
exit 0
`;

  let finished = false;
  let stdoutBuf = '';
  let child = null;
  let hardTimer = null;

  const finish = (reason) => {
    if (finished) return;
    finished = true;
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (child && child.exitCode === null && !child.killed) {
      try { child.kill(); } catch (_) {}
    }
    child = null;
    try {
      onDone({ renamed: reason === 'RENAMED', reason: reason.toLowerCase() });
    } catch (_) {}
  };

  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch (_) {
    setImmediate(() => finish('ERROR'));
    return { stop: () => finish('STOPPED') };
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf = (stdoutBuf + chunk).slice(-256);
    const m = stdoutBuf.match(/RENAMED|EXITED|TIMEOUT/);
    if (m) finish(m[0]);
  });
  child.on('error', () => finish('ERROR'));
  // 'close' fires after stdout is drained, so a RENAMED/EXITED line is never missed
  child.on('close', () => finish('TIMEOUT'));

  // Safety net: never let PowerShell outlive the watch window (+ Add-Type compile time)
  hardTimer = setTimeout(() => finish('TIMEOUT'), MAX_WATCH_MS + 15000);
  if (typeof hardTimer.unref === 'function') hardTimer.unref();

  return {
    stop: () => finish('STOPPED')
  };
}

module.exports = { startGameTitleWatcher };
