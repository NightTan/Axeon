const { spawn } = require('child_process');

function startGameTitleWatcher(targetTitle) {
  if (process.platform !== 'win32' || !targetTitle) return { stop: () => {} };

  const safeTitle = String(targetTitle).replace(/'/g, "''");
  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinTitleHelper {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool SetWindowTextW(IntPtr hWnd, string lpString);
}
"@
$target = '${safeTitle}'
while ($true) {
  $procs = Get-Process -Name javaw,java -ErrorAction SilentlyContinue
  foreach ($p in $procs) {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero -and $p.MainWindowTitle -like 'Minecraft*') {
      [WinTitleHelper]::SetWindowTextW($p.MainWindowHandle, $target) | Out-Null
    }
  }
  Start-Sleep -Milliseconds 1500
}
`;

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { windowsHide: true, stdio: 'ignore' }
  );
  child.on('error', () => {});

  return {
    stop: () => {
      try { child.kill(); } catch (_) {}
    }
  };
}

module.exports = { startGameTitleWatcher };
