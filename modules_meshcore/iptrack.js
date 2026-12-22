/**
 * @description MeshCentral IP Track agent-side module (ES5 compatible with MeshAgent Duktape)
 * Collects Windows native geolocation (if enabled) and nearby Wi-Fi BSSIDs for BeaconDB positioning.
 */
"use strict";

var mesh = null;
var isScanning = false;

function buildPowerShellScript(enableLocation) {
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
    return lines.join('\n');
}

function sendReport(sessionId, payload) {
    try {
        var cmd = {
            action: 'plugin',
            plugin: 'iptrack',
            method: 'locationReport',
            sessionId: sessionId || null,
            osLocation: (payload && payload.osLocation) ? payload.osLocation : null,
            wifi: (payload && payload.wifi && payload.wifi.length) ? payload.wifi : []
        };
        if (mesh && typeof mesh.SendCommand === 'function') {
            mesh.SendCommand(cmd);
        }
    } catch (ex) {
        // Ignore send errors on closing sockets
    }
}

function collectWindowsLocation(sessionId, enableLocation) {
    if (isScanning) return;
    isScanning = true;

    try {
        var cp = require('child_process');
        var script = buildPowerShellScript(Boolean(enableLocation));
        var child = cp.execFile(
            process.env.SystemRoot
                ? (process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
                : 'powershell.exe',
            ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]
        );
        child.stdout.str = '';
        child.stdout.on('data', function (chunk) {
            this.str += chunk.toString();
        });
        child.stderr.on('data', function () {
            // Suppress stderr noise
        });
        child.on('exit', function () {
            isScanning = false;
            var raw = (child.stdout.str || '').trim();
            if (!raw) {
                sendReport(sessionId, null);
                return;
            }
            // Extract last JSON object line in case PowerShell emitted banners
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
    } catch (err) {
        isScanning = false;
        sendReport(sessionId, null);
    }
}

function consoleaction(args, rights, sessionid, parent) {
    mesh = parent || this;
    if (!args) return '';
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
