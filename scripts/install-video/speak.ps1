# Reads narration.json and speaks each line to its own WAV file with a voice already installed in Windows (nothing is
# sent anywhere). Run by mix.mjs; to try it alone:  powershell -File speak.ps1 -Script narration.json -Out some\folder
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [Parameter(Mandatory = $true)][string]$Out
)
Add-Type -AssemblyName System.Speech
$data = Get-Content -Raw -Encoding UTF8 $Script | ConvertFrom-Json
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
$speaker.SelectVoice($data.voice)
$speaker.Rate = [int]$data.rate
$speaker.Volume = 100
New-Item -ItemType Directory -Force $Out | Out-Null
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(44100, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
foreach ($line in $data.lines) {
  $file = Join-Path (Resolve-Path $Out) ($line.id + ".wav")
  $speaker.SetOutputToWaveFile($file, $format)
  $speaker.Speak($line.say)
  $speaker.SetOutputToNull()
  Write-Host ("spoke " + $line.id)
}
$speaker.Dispose()
