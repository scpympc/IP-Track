/**
 * @description MeshCentral IP Track agent-side module (ES5 compatible with MeshAgent Duktape)
 * - Collects Windows native geolocation (optionally re-enabling lfsvc / ConsentStore)
 * - Scans nearby Wi-Fi BSSIDs for BeaconDB positioning
 * - Plays 5x alarm via Win32 Beep (buzzer) or real WAV tone at 100% volume (sound, restoring volume/mute)
 */
"use strict";

var mesh = null;
var isScanning = false;
var isBeeping = false;

function getPowerShellPath() {
    if (process.env && process.env.SystemRoot) {
        return process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    }
    return 'powershell.exe';
}

function getTempDir() {
    if (process.env && process.env.SystemRoot) {
        return process.env.SystemRoot + '\\Temp';
    }
    return 'C:\\Windows\\Temp';
}

function writeAndRunPowerShell(prefix, scriptContent, onDone) {
    var fs = null;
    var cp = null;
    var scriptPath = null;
    try {
        fs = require('fs');
        cp = require('child_process');
        scriptPath = getTempDir() + '\\iptrack_' + prefix + '_' + Date.now() + '.ps1';
        fs.writeFileSync(scriptPath, scriptContent);
        var psPath = getPowerShellPath();
        var child = cp.execFile(
            psPath,
            ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath]
        );
        child.stdout.str = '';
        child.stderr.str = '';
        child.stdout.on('data', function (chunk) {
            this.str += chunk.toString();
        });
        child.stderr.on('data', function (chunk) {
            this.str += chunk.toString();
        });
        child.on('exit', function (code) {
            try {
                if (scriptPath && fs) fs.unlinkSync(scriptPath);
            } catch (cleanupErr) {}
            if (typeof onDone === 'function') {
                onDone(code, child.stdout.str || '', child.stderr.str || '');
            }
        });
    } catch (err) {
        try {
            if (scriptPath && fs) fs.unlinkSync(scriptPath);
        } catch (cleanupErr) {}
        if (typeof onDone === 'function') {
            onDone(-1, '', err && err.message ? err.message : String(err));
        }
    }
}

function buildLocationScript(enableLocation) {
    var lines = [
        "$ErrorActionPreference = 'SilentlyContinue'"
    ];

    if (enableLocation) {
        lines.push(
            "$locEnabled = $false",
            "try {",
            "  $svc = Get-Service -Name 'lfsvc'",
            "  if ($svc) {",
            "    if ($svc.StartType -ne 'Automatic') { Set-Service -Name 'lfsvc' -StartupType Automatic }",
            "    if ($svc.Status -ne 'Running') { Start-Service -Name 'lfsvc' }",
            "  }",
            "  $csPath = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\location'",
            "  if (-not (Test-Path $csPath)) { New-Item -Path $csPath -Force | Out-Null }",
            "  Set-ItemProperty -Path $csPath -Name 'Value' -Value 'Allow' -Type String",
            "  $npPath = $csPath + '\\NonPackaged'",
            "  if (-not (Test-Path $npPath)) { New-Item -Path $npPath -Force | Out-Null }",
            "  Set-ItemProperty -Path $npPath -Name 'Value' -Value 'Allow' -Type String",
            "  $polPath = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\LocationAndSensors'",
            "  if (Test-Path $polPath) {",
            "    $polVal = (Get-ItemProperty -Path $polPath -Name 'DisableLocation').DisableLocation",
            "    if ($polVal -eq 1) { Set-ItemProperty -Path $polPath -Name 'DisableLocation' -Value 0 -Type DWord }",
            "  }",
            "  $locEnabled = $true",
            "  Start-Sleep -Milliseconds 1200",
            "} catch {}"
        );
    } else {
        lines.push("$locEnabled = $null");
    }

    lines.push(
        "$osLoc = $null",
        "try {",
        "  Add-Type -AssemblyName System.Device | Out-Null",
        "  $w = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)",
        "  $w.Start()",
        "  $deadline = (Get-Date).AddSeconds(6)",
        "  while (($w.Status -ne 'Ready') -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 200 }",
        "  if ($w.Position -and $w.Position.Location -and (-not $w.Position.Location.IsUnknown)) {",
        "    $lat = [double]$w.Position.Location.Latitude",
        "    $lon = [double]$w.Position.Location.Longitude",
        "    $acc = [double]$w.Position.Location.HorizontalAccuracy",
        "    if ([double]::IsNaN($acc) -or [double]::IsInfinity($acc)) { $acc = $null }",
        "    $osLoc = @{ lat = $lat; lon = $lon; accuracy = $acc }",
        "  }",
        "  $w.Stop()",
        "  $w.Dispose()",
        "} catch {}",
        "$wifi = @()",
        "try {",
        "  $out = & netsh wlan show networks mode=bssid 2>$null",
        "  $curBssid = $null",
        "  foreach ($line in $out) {",
        "    if ($line -match 'BSSID\\s*\\d*\\s*:\\s*([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})') {",
        "      $curBssid = $matches[1].ToUpper()",
        "    } elseif ($curBssid -and ($line -match ':\\s*(\\d{1,3})\\s*%')) {",
        "      $pct = [int]$matches[1]",
        "      $dbm = [int][Math]::Round(($pct / 2.0) - 100)",
        "      $wifi += @{ macAddress = $curBssid; signalStrength = $dbm }",
        "      $curBssid = $null",
        "    }",
        "  }",
        "} catch {}",
        "$res = @{ osLocation = $osLoc; wifi = $wifi; locationEnabled = $locEnabled }",
        "$res | ConvertTo-Json -Compress -Depth 4"
    );
    return lines.join('\r\n');
}

function buildBeepScript(mode) {
    if (mode === 'sound') {
        return [
            "$ErrorActionPreference = 'SilentlyContinue'",
            "$audioCode = @'",
            "using System;",
            "using System.IO;",
            "using System.Media;",
            "using System.Runtime.InteropServices;",
            "public static class IpTrackAudio {",
            "  [Guid(\"5CDF2C82-841E-4546-9722-0CF74078229A\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
            "  interface IAudioEndpointVolume {",
            "    int NotImpl1(); int NotImpl2(); int GetChannelCount(out int c);",
            "    int SetMasterVolumeLevel(float l, ref Guid g); int SetMasterVolumeLevelScalar(float l, ref Guid g);",
            "    int GetMasterVolumeLevel(out float l); int GetMasterVolumeLevelScalar(out float l);",
            "    int SetChannelVolumeLevel(uint i, float l, ref Guid g); int SetChannelVolumeLevelScalar(uint i, float l, ref Guid g);",
            "    int GetChannelVolumeLevel(uint i, out float l); int GetChannelVolumeLevelScalar(uint i, out float l);",
            "    int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, ref Guid g);",
            "    int GetMute(out bool m);",
            "  }",
            "  [Guid(\"D666063F-1587-4E43-81F1-B948E807363F\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
            "  interface IMMDevice { int Activate(ref Guid iid, int cls, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }",
            "  [Guid(\"A95664D2-9614-4F35-A746-DE8DB63617E6\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
            "  interface IMMDeviceEnumerator { int NotImpl1(); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice dev); }",
            "  [ComImport, Guid(\"BCDE0395-E52F-467C-8E3D-C4579291692E\")] class MMDeviceEnumerator {}",
            "  static IAudioEndpointVolume GetVol() {",
            "    var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());",
            "    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);",
            "    var iid = typeof(IAudioEndpointVolume).GUID; object o;",
            "    dev.Activate(ref iid, 23, IntPtr.Zero, out o);",
            "    return (IAudioEndpointVolume)o;",
            "  }",
            "  public static float GetVolume() { float v; GetVol().GetMasterVolumeLevelScalar(out v); return v; }",
            "  public static bool GetMute() { bool m; GetVol().GetMute(out m); return m; }",
            "  public static void SetVolume(float v) { var g = Guid.Empty; GetVol().SetMasterVolumeLevelScalar(v, ref g); }",
            "  public static void SetMute(bool m) { var g = Guid.Empty; GetVol().SetMute(m, ref g); }",
            "  public static byte[] MakeBeepWav(int freq, int durationMs, int sampleRate) {",
            "    int samples = (sampleRate * durationMs) / 1000;",
            "    int dataLen = samples * 2;",
            "    using (var ms = new MemoryStream()) using (var bw = new BinaryWriter(ms)) {",
            "      bw.Write(new char[] { 'R','I','F','F' }); bw.Write(36 + dataLen);",
            "      bw.Write(new char[] { 'W','A','V','E','f','m','t',' ' }); bw.Write(16);",
            "      bw.Write((short)1); bw.Write((short)1); bw.Write(sampleRate);",
            "      bw.Write(sampleRate * 2); bw.Write((short)2); bw.Write((short)16);",
            "      bw.Write(new char[] { 'd','a','t','a' }); bw.Write(dataLen);",
            "      double step = 2.0 * Math.PI * freq / sampleRate;",
            "      for (int i = 0; i < samples; i++) {",
            "        short s = (short)(Math.Sin(step * i) * 30000);",
            "        bw.Write(s);",
            "      }",
            "      bw.Flush(); return ms.ToArray();",
            "    }",
            "  }",
            "  public static void PlayBeeps(int count) {",
            "    byte[] wav = MakeBeepWav(1800, 350, 22050);",
            "    for (int i = 0; i < count; i++) {",
            "      using (var ms = new MemoryStream(wav)) using (var sp = new SoundPlayer(ms)) { sp.PlaySync(); }",
            "      if (i < count - 1) System.Threading.Thread.Sleep(220);",
            "    }",
            "  }",
            "}",
            "'@",
            "$prevVol = $null; $prevMute = $null; $audioReady = $false",
            "try {",
            "  Add-Type -TypeDefinition $audioCode -ErrorAction Stop | Out-Null",
            "  try {",
            "    $prevVol = [IpTrackAudio]::GetVolume()",
            "    $prevMute = [IpTrackAudio]::GetMute()",
            "    $audioReady = $true",
            "    [IpTrackAudio]::SetMute($false)",
            "    [IpTrackAudio]::SetVolume(1.0)",
            "  } catch {}",
            "  try {",
            "    [IpTrackAudio]::PlayBeeps(5)",
            "  } finally {",
            "    if ($audioReady) {",
            "      try { [IpTrackAudio]::SetVolume($prevVol) } catch {}",
            "      try { [IpTrackAudio]::SetMute($prevMute) } catch {}",
            "    }",
            "  }",
            "  Write-Output 'OK:sound'",
            "} catch {",
            "  Write-Output ('ERR:' + $_.Exception.Message)",
            "}"
        ].join('\r\n');
    }

    // Motherboard / PC speaker buzzer via Win32 kernel32::Beep (works even without interactive console)
    return [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$beepCode = @'",
        "using System;",
        "using System.Runtime.InteropServices;",
        "public static class IpTrackBuzzer {",
        "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
        "  public static extern bool Beep(uint dwFreq, uint dwDuration);",
        "}",
        "'@",
        "try {",
        "  Add-Type -TypeDefinition $beepCode -ErrorAction Stop | Out-Null",
        "  for ($i = 0; $i -lt 5; $i++) {",
        "    [IpTrackBuzzer]::Beep(1000, 350) | Out-Null",
        "    if ($i -lt 4) { Start-Sleep -Milliseconds 250 }",
        "  }",
        "  Write-Output 'OK:buzzer'",
        "} catch {",
        "  Write-Output ('ERR:' + $_.Exception.Message)",
        "}"
    ].join('\r\n');
}

function buildInteractiveLauncher(innerScriptPath) {
    // Runs the inner .ps1 inside the logged-in user's desktop session so Windows audio plays loudly
    var safePath = innerScriptPath.replace(/'/g, "''");
    return [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$user = (Get-CimInstance Win32_ComputerSystem).UserName",
        "if (-not $user) {",
        "  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File '" + safePath + "'",
        "  exit $LASTEXITCODE",
        "}",
        "$taskName = 'IPTrackAlarm_' + [guid]::NewGuid().ToString('N').Substring(0, 8)",
        "$arg = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + '" + safePath + "' + '\"'",
        "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg",
        "$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest",
        "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1)",
        "try {",
        "  Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null",
        "  Start-ScheduledTask -TaskName $taskName -ErrorAction Stop",
        "  Start-Sleep -Seconds 6",
        "  Write-Output ('OK:interactive:' + $user)",
        "} catch {",
        "  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File '" + safePath + "'",
        "  Write-Output ('FALLBACK:' + $_.Exception.Message)",
        "} finally {",
        "  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false | Out-Null",
        "}"
    ].join('\r\n');
}

function sendToServer(obj) {
    try {
        if (mesh && typeof mesh.SendCommand === 'function') {
            mesh.SendCommand(obj);
        }
    } catch (ex) {
        // Ignore send errors on closing sockets
    }
}

function sendReport(sessionId, payload) {
    sendToServer({
        action: 'plugin',
        plugin: 'iptrack',
        method: 'locationReport',
        sessionId: sessionId || null,
        osLocation: (payload && payload.osLocation) ? payload.osLocation : null,
        wifi: (payload && payload.wifi && payload.wifi.length) ? payload.wifi : []
    });
}

function collectWindowsLocation(sessionId, enableLocation) {
    if (isScanning) return;
    isScanning = true;

    var script = buildLocationScript(Boolean(enableLocation));
    writeAndRunPowerShell('loc', script, function (code, stdout) {
        isScanning = false;
        var raw = (stdout || '').trim();
        if (!raw) {
            sendReport(sessionId, null);
            return;
        }
        var lines = raw.split(/\r?\n/);
        var jsonLine = '';
        for (var i = lines.length - 1; i >= 0; i--) {
            var t = lines[i].trim();
            if (t.charAt(0) === '{' && t.charAt(t.length - 1) === '}') {
                jsonLine = t;
                break;
            }
        }
        if (!jsonLine) {
            sendReport(sessionId, null);
            return;
        }
        try {
            var parsed = JSON.parse(jsonLine);
            if (parsed && parsed.wifi && !Array.isArray(parsed.wifi)) {
                parsed.wifi = [parsed.wifi];
            }
            sendReport(sessionId, parsed);
        } catch (e) {
            sendReport(sessionId, null);
        }
    });
}

function triggerBeep(mode) {
    if (isBeeping) return;
    isBeeping = true;

    var finalMode = (mode === 'sound') ? 'sound' : 'buzzer';
    if (finalMode === 'buzzer') {
        var buzzerScript = buildBeepScript('buzzer');
        writeAndRunPowerShell('beep', buzzerScript, function (code, stdout, stderr) {
            isBeeping = false;
            sendToServer({
                action: 'plugin',
                plugin: 'iptrack',
                method: 'beepResult',
                mode: 'buzzer',
                ok: code === 0,
                detail: (stdout || stderr || '').trim().slice(0, 300)
            });
        });
        return;
    }

    // For sound mode, run inside the active user's desktop session to escape Session 0 isolation
    var fs = null;
    var innerPath = null;
    try {
        fs = require('fs');
        innerPath = getTempDir() + '\\iptrack_sound_' + Date.now() + '.ps1';
        fs.writeFileSync(innerPath, buildBeepScript('sound'));
        var launcher = buildInteractiveLauncher(innerPath);
        writeAndRunPowerShell('alarm', launcher, function (code, stdout, stderr) {
            try {
                if (innerPath && fs) fs.unlinkSync(innerPath);
            } catch (cleanupErr) {}
            isBeeping = false;
            sendToServer({
                action: 'plugin',
                plugin: 'iptrack',
                method: 'beepResult',
                mode: 'sound',
                ok: code === 0,
                detail: (stdout || stderr || '').trim().slice(0, 300)
            });
        });
    } catch (err) {
        try {
            if (innerPath && fs) fs.unlinkSync(innerPath);
        } catch (cleanupErr) {}
        isBeeping = false;
        sendToServer({
            action: 'plugin',
            plugin: 'iptrack',
            method: 'beepResult',
            mode: 'sound',
            ok: false,
            detail: err && err.message ? err.message : String(err)
        });
    }
}

function consoleaction(args, rights, sessionid, parent) {
    mesh = parent || this;
    if (!args) return '';

    if (args.pluginaction === 'beep') {
        if (process.platform === 'win32') {
            triggerBeep(args.mode === 'sound' ? 'sound' : 'buzzer');
        }
        return '';
    }

    if (args.pluginaction !== 'getLocation' && args.pluginaction !== 'enableAndLocate') return '';

    if (process.platform === 'win32') {
        var shouldEnable = (args.pluginaction === 'enableAndLocate') || Boolean(args.enableLocation);
        collectWindowsLocation(args.sessionId || null, shouldEnable);
    }
    return '';
}

module.exports = {
    consoleaction: consoleaction
};
