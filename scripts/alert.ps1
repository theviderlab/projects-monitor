# Alerts outside VS Code (architecture.md 7.10, D39, D40). Launched hidden by the extension with
# `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File alert.ps1`.
#
# Reads a JSON from stdin (UTF-8):
#   { "toast": { "aumid": "...", "xml": "<toast>...</toast>", "tag": "...", "group": "..." } | null,
#     "sound": "C:\\...\\file.wav" | null }
# The XML comes already built and escaped by the extension (src/core/alerts.ts). No data goes
# through the command line.
#
# Order: the toast first; if it fails, exits with 2 without playing the sound (the extension
# releases the alert and repeats it inside VS Code, with its sound). The sound is optional: if
# it fails, it still exits with 0. Never writes to stdout.

$ErrorActionPreference = 'Stop'
try {
  $reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding($false)))
  $req = $reader.ReadToEnd() | ConvertFrom-Json
} catch {
  exit 1
}

if ($req.toast) {
  try {
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
    $doc.LoadXml([string]$req.toast.xml)
    $n = New-Object Windows.UI.Notifications.ToastNotification $doc
    if ($req.toast.tag) { $n.Tag = [string]$req.toast.tag }
    if ($req.toast.group) { $n.Group = [string]$req.toast.group }
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier([string]$req.toast.aumid).Show($n)
  } catch {
    exit 2
  }
}

if ($req.sound) {
  try {
    $player = New-Object Media.SoundPlayer ([string]$req.sound)
    $player.Load()
    $player.PlaySync()
  } catch {
    # The sound is an extra: it does not change the result.
  }
}
exit 0
