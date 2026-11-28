param([string]$InPath, [string]$OutPath)
<#
  Windows.Media.Ocr 本地识别（零依赖、零 API 成本）
  为什么不用 StorageFile.GetFileFromPathAsync：普通 PowerShell 进程没有 app container
  能力，WinRT 会抛 UnauthorizedAccessException（实测）。所以用 GDI+ 解码后
  CreateCopyFromBuffer 送进 OCR 引擎 —— 这条路在受限进程里能跑通。
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType=WindowsRuntime]

try {
  $bmp = [System.Drawing.Bitmap]::new($InPath)
  $w = $bmp.Width; $h = $bmp.Height
  $rect = [System.Drawing.Rectangle]::new(0, 0, $w, $h)
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $len = $data.Stride * $h
  $bytes = New-Object byte[] $len
  [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $len)
  $bmp.UnlockBits($data)
  $bmp.Dispose()

  $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer([byte[]]$bytes)
  $sb = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer(
    $buf,
    [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
    $w, $h,
    [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied
  )

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) { throw "no ocr engine available" }
  $lang = $engine.RecognizerLanguage.LanguageTag

  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  $task = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke($null, @($engine.RecognizeAsync($sb)))
  $task.Wait(-1) | Out-Null
  $res = $task.Result

  # 引擎会在 CJK 字符之间插空格（"手 写 笔 记"），这里压回去：
  # 只有「非空白 ASCII 之间」的空格才是真实的词间隔。
  function Merge-Cjk([string]$s) {
    if (-not $s) { return "" }
    $s = [regex]::Replace($s, '(?<=[\u3000-\u9fff\uff00-\uffef])\s+(?=[\u3000-\u9fff\uff00-\uffef])', '')
    return $s.Trim()
  }

  $lines = @()
  foreach ($l in $res.Lines) {
    $t = Merge-Cjk $l.Text
    if ($t) {
      $words = @()
      foreach ($wd in $l.Words) {
        $words += [pscustomobject]@{
          text = (Merge-Cjk $wd.Text)
          x = $wd.BoundingRect.X
          y = $wd.BoundingRect.Y
          w = $wd.BoundingRect.Width
          h = $wd.BoundingRect.Height
        }
      }
      $lines += [pscustomobject]@{ text = $t; words = $words }
    }
  }

  $obj = [pscustomobject]@{
    ok      = $true
    engine  = "windows.ocr"
    version = $PSVersionTable.PSVersion.ToString()
    lang    = $lang
    text    = (($lines | ForEach-Object { $_.text }) -join "`n")
    lines   = $lines
    width   = $w
    height  = $h
  }
} catch {
  $obj = [pscustomobject]@{
    ok     = $false
    engine = "windows.ocr"
    error  = $_.Exception.ToString()
    text   = ""
    lines  = @()
  }
}

[System.IO.File]::WriteAllText($OutPath, ($obj | ConvertTo-Json -Depth 8 -Compress), (New-Object System.Text.UTF8Encoding($false)))
if (-not $obj.ok) { exit 1 } else { exit 0 }
