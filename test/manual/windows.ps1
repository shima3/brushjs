# Presses Ctrl-C in BrushJS again and again, in a console of Windows.
# README.md, in this folder, says how to use it. Windows PowerShell 5.1 or later.
param(
  [string]$BrushJS = "$PSScriptRoot\..\..",
  [int]$Seconds = 45,
  [string]$Tools = "C:\Program Files\Git\usr\bin",
  # Given by the script to itself: one form, and the folder of its results.
  [string]$Form, [string]$Dir
)
$ErrorActionPreference = "Stop"

# Each line makes the file sN, waits, and then does what Ctrl-C has to prevent:
# it makes lateN.
$lines = [ordered]@{
  plain = 'echo >sN; sleep 5; echo >lateN'
  subst = 'x=$(echo >sN; sleep 5; echo >lateN)'
  pipe  = 'echo >sN; { sleep 5; echo >lateN; } | cat'
  read  = 'read v < <(echo >sN; sleep 5); echo >lateN'
  wait  = 'sleep 5 & echo >sN; wait; echo >lateN'
  loop  = 'true.exe; echo >sN; while :; do :; done; echo >lateN'
}

if (!$Form) {
  # A process of its own for each form, as it leaves its console for the one of
  # BrushJS, and could not write here any more.
  # A \ before the closing quote is written twice, or it would escape the quote.
  $BrushJS = (Resolve-Path $BrushJS).Path -replace '\\+$', '$0$0'
  $Tools = $Tools -replace '\\+$', '$0$0'
  $root = Join-Path ([IO.Path]::GetTempPath()) "brushjs-windows-$PID"
  $jobs = foreach ($f in $lines.Keys) {
    $d = "$root\$f"
    $null = New-Item -ItemType Directory -Force $d
    $a = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -BrushJS `"$BrushJS`" -Seconds $Seconds -Tools `"$Tools`" -Form $f -Dir `"$d`""
    $p = Start-Process powershell.exe $a -WindowStyle Hidden -PassThru
    $null = $p.Handle  # else ExitCode is empty
    [pscustomobject]@{ Form = $f; Dir = $d; Process = $p }
  }
  $good = $true
  foreach ($j in $jobs) {
    $j.Process.WaitForExit()
    if (Test-Path "$($j.Dir)\result.txt") { Get-Content "$($j.Dir)\result.txt" } else { "{0,-6} no result" -f $j.Form }
    if ($j.Process.ExitCode -ne 0) { $good = $false }
  }
  Remove-Item -Recurse -Force $root -ErrorAction SilentlyContinue
  exit $(if ($good) { 0 } else { 1 })
}

Add-Type @"
using System; using System.Runtime.InteropServices;
public class Con {
  [DllImport("kernel32")] public static extern bool FreeConsole();
  [DllImport("kernel32")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32")] public static extern bool GenerateConsoleCtrlEvent(uint what, uint group);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint how, uint flags, IntPtr template);
  [StructLayout(LayoutKind.Explicit)] struct Rec {
    [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public int Down; [FieldOffset(8)] public ushort Repeat;
    [FieldOffset(10)] public ushort Key; [FieldOffset(12)] public ushort Scan; [FieldOffset(14)] public char Ch; [FieldOffset(16)] public uint Control; }
  [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool WriteConsoleInputW(IntPtr h, Rec[] r, uint n, out uint written);
  public static void Type(string s) {
    IntPtr h = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    foreach (char c in s) {
      var r = new Rec[2];
      for (int i = 0; i < 2; i++) { r[i].Type = 1; r[i].Down = 1 - i; r[i].Repeat = 1; r[i].Ch = c; r[i].Key = (ushort)(c == '\r' ? 13 : 0); }
      uint n; WriteConsoleInputW(h, r, 2, out n);
    }
    CloseHandle(h);
  }
}
"@

# Not the history and the rc files of the user.
foreach ($v in "USERPROFILE", "HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME") { Set-Item "env:$v" $Dir }
$env:PATH = "$Tools;$env:PATH"

function Until($file, $seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    if ((Test-Path $file) -and (Get-Item $file).Length) { return $true }
    Start-Sleep -Milliseconds 10
  }
  return $false
}

function Start-Brush {
  $p = Start-Process node.exe "`"$BrushJS\bin\brushjs.js`"" -WorkingDirectory $Dir -WindowStyle Hidden -PassThru
  $null = [Con]::FreeConsole()
  $end = (Get-Date).AddSeconds(10)
  while (![Con]::AttachConsole($p.Id)) {
    if ((Get-Date) -gt $end) { throw "no console" }
    Start-Sleep -Milliseconds 50
  }
  # Ctrl-C goes to all programs of the console: this one ignores it.
  $null = [Con]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
  Remove-Item "$Dir\ready" -ErrorAction SilentlyContinue
  [Con]::Type("echo >ready`r")
  if (!(Until "$Dir\ready" 20)) { $p.Kill(); throw "BrushJS does not run a line" }
  return $p
}

$counts = @{}; $first = @{}; $n = 0; $slowest = 0
try {
  $p = Start-Brush
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) {
    $n++
    [Con]::Type($lines[$Form].Replace("N", "$n") + "`r")
    if (!(Until "$Dir\s$n" 5)) { $result = "did not start" } else {
      $delay = $n * 13 % 120
      Start-Sleep -Milliseconds $delay
      $pressed = Get-Date
      $null = [Con]::GenerateConsoleCtrlEvent(0, 0)
      Start-Sleep -Milliseconds 30
      [Con]::Type("echo `$? >r$n`r")
      $came = Until "$Dir\r$n" 3
      $took = ((Get-Date) - $pressed).TotalSeconds
      if ($p.HasExited) { $result = "ended" }
      elseif (!$came) { $result = "Ctrl-C lost" }
      elseif ((Get-Content "$Dir\r$n").Trim() -ne "130") { $result = "wrong status" }
      else { $result = "ok"; if ($took -gt $slowest) { $slowest = $took } }
    }
    $counts[$result]++
    if ($result -ne "ok") {
      if (!$first[$result]) { $first[$result] = "$delay ms, time $n" }
      if (!$p.HasExited) { $p.Kill() }
      $p = Start-Brush
    }
  }
  Start-Sleep -Milliseconds 5500  # a sleep that was left behind would end now
  $late = @(Get-ChildItem "$Dir\late*").Count
  if ($late) { $counts["rest ran"] = $late }
} catch {
  $counts["error: $_"]++
} finally {
  if ($p -and !$p.HasExited) { $p.Kill() }
}
$text = @("{0,-6} {1}; slowest {2:0.0} s" -f $Form, (($counts.Keys | Sort-Object | ForEach-Object { "$_ $($counts[$_])" }) -join ", "), $slowest)
$text += $first.Keys | ForEach-Object { "    first $_, at $($first[$_])" }
[IO.File]::WriteAllLines("$Dir\result.txt", [string[]]$text)
exit $(if ($counts.Count -eq 1 -and $counts["ok"]) { 0 } else { 1 })
