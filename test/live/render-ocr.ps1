# Synthetic text only. No screen capture, window, clipboard or user input.
param([string]$Root)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
function Write-OcrTestLine([string]$Name, [string]$Text, [string]$Face, [int]$Size,
    [Drawing.Text.TextRenderingHint]$Hint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit) {
  $image = [Drawing.Bitmap]::new(360, 88)
  $graphics = [Drawing.Graphics]::FromImage($image)
  $font = [Drawing.Font]::new($Face, $Size, [Drawing.GraphicsUnit]::Pixel)
  try {
    $graphics.Clear([Drawing.Color]::White)
    $graphics.TextRenderingHint = $Hint
    $graphics.DrawString($Text, $font, [Drawing.Brushes]::Black, 24, 18)
    $image.Save((Join-Path $Root "$Name sample.png"), [Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $font.Dispose()
    $graphics.Dispose()
    $image.Dispose()
  }
}
Write-OcrTestLine 'small' 'System Settings' 'Segoe UI' 12
Write-OcrTestLine 'single' 'Settings' 'Segoe UI' 12
Write-OcrTestLine 'small-cjk' (-join [char[]]@(0x5b89,0x88c5,0x9009,0x9879)) 'Microsoft YaHei UI' 12
Write-OcrTestLine 'cjk' (-join [char[]]@(0x5b89,0x88c5,0x9009,0x9879)) 'Microsoft YaHei UI' 26
