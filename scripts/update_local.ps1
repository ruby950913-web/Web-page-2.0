#requires -Version 5.1
<#
.SYNOPSIS
    MedCare Expo Radar 本機展覽自動抓取更新腳本（每 3 天執行一次）
.DESCRIPTION
    直接利用 Windows 內建 PowerShell 連線抓取國內外醫療、輔具、長照、遠距醫療展覽 RSS，
    嚴格過濾非展覽新聞，並同步更新 data/exhibitions.json 與 data/exhibitions.js。
#>

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
$JsonPath = Join-Path $RootDir "data\exhibitions.json"
$JsPath   = Join-Path $RootDir "data\exhibitions.js"

if (-not (Test-Path $JsonPath)) {
    throw "找不到資料檔：$JsonPath"
}

$Data = Get-Content -Path $JsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$Existing = @($Data.exhibitions)
$MergedMap = @{}
$SeenKeys = New-Object 'System.Collections.Generic.HashSet[string]'

function Get-NormKey($Title, $StartDate) {
    $norm = ($Title.ToLower() -replace '[^a-z0-9\u4e00-\u9fff]+', '')
    $prefix = if ($norm.Length -gt 36) { $norm.Substring(0, 36) } else { $norm }
    return "$prefix|$StartDate"
}

foreach ($ex in $Existing) {
    $MergedMap[$ex.id] = $ex
    [void]$SeenKeys.Add((Get-NormKey $ex.title $ex.startDate))
}

$ExpoIncludeRegex = '(展覽|博覽會|大展|特展|展會|醫療展|照護展|輔具展|expo|exhibition|trade\s*fair|trade\s*show|medica|rehacare|himss|atlife|caretex|care\s*show|cares\s*expo)'
$ExpoExcludeRegex = '(股價|盤中|漲停|跌停|財報|營收|法說會|徵才|判決|車禍|詐騙|股票|ETF)'

$Queries = @(
    @{ Region = "國內"; Q = "台灣 輔具 長照 展覽 2027 OR 2026"; Locale = "hl=zh-TW&gl=TW&ceid=TW:zh-Hant" },
    @{ Region = "國內"; Q = "台灣 智慧醫療 遠距醫療 展覽 博覽會"; Locale = "hl=zh-TW&gl=TW&ceid=TW:zh-Hant" },
    @{ Region = "國外"; Q = "assistive technology rehabilitation expo 2027"; Locale = "hl=en-US&gl=US&ceid=US:en" },
    @{ Region = "國外"; Q = "telemedicine digital health exhibition 2027"; Locale = "hl=en-US&gl=US&ceid=US:en" }
)

function Infer-Categories($Text) {
    $cats = New-Object System.Collections.Generic.List[string]
    if ($Text -match '(輔具|復健|輪椅|義肢|無障礙|assistive|rehab|rehacare|exoskeleton|mobility)') { $cats.Add("輔具") }
    if ($Text -match '(長照|照護|銀髮|高齡|養老|介護|caretex|care show|cares expo|long-term care|elder)') { $cats.Add("長照") }
    if ($Text -match '(遠距|遠端|telemedicine|telehealth|remote patient|mhealth|虛擬醫療)') { $cats.Add("遠距醫療") }
    if ($Text -match '(智慧醫療|數位醫療|醫療科技|ai醫療|smart health|digital health|himss|medica|health it|whx)') { $cats.Add("智慧醫療") }
    if ($cats.Count -eq 0) { $cats.Add("智慧醫療") }
    return @($cats)
}

$NewCount = 0
$FilteredOut = 0

foreach ($qObj in $Queries) {
    $encodedQ = [System.Uri]::EscapeDataString($qObj.Q)
    $rssUrl = "https://news.google.com/rss/search?q=$encodedQ&$($qObj.Locale)"
    try {
        $resp = Invoke-WebRequest -Uri $rssUrl -UseBasicParsing -TimeoutSec 15 -Headers @{ "User-Agent" = "MedCareExpoRadar/1.0" }
        [xml]$xml = $resp.Content
        $nodes = $xml.rss.channel.item | Select-Object -First 15
        foreach ($node in $nodes) {
            $title = ($node.title -replace '<[^>]+>', ' ').Trim()
            $desc = ($node.description -replace '<[^>]+>', ' ').Trim()
            $combined = "$title $desc"

            if (($combined -notmatch $ExpoIncludeRegex) -or ($combined -match $ExpoExcludeRegex)) {
                $FilteredOut++
                continue
            }

            if ($combined -match '(202[6-8])[-/年](\d{1,2})[-/月](\d{1,2})') {
                $y = [int]$Matches[1]; $mo = [int]$Matches[2]; $d = [int]$Matches[3]
                if ($mo -ge 1 -and $mo -le 12 -and $d -ge 1 -and $d -le 31) {
                    $isoDate = "{0:D4}-{1:D2}-{2:D2}" -f $y, $mo, $d
                } else {
                    $FilteredOut++
                    continue
                }
            } else {
                $FilteredOut++
                continue
            }

            $key = Get-NormKey $title $isoDate
            if ($SeenKeys.Contains($key)) { continue }

            $sha = [System.Security.Cryptography.SHA1]::Create()
            $bytes = [System.Text.Encoding]::UTF8.GetBytes("$title$isoDate")
            $hashHex = ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLower().Substring(0, 10)
            $id = "auto-$hashHex"

            $isDomestic = $combined -match '(台灣|臺灣|台北|臺北|台中|高雄|南港|taiwan|taipei)'
            $region = if ($isDomestic) { "國內" } else { $qObj.Region }
            $cats = Infer-Categories $combined
            $isKaohsiung = ($region -eq "國內") -and ($combined -match '高雄')

            $newExpo = [PSCustomObject]@{
                id = $id
                title = $title
                titleEn = ""
                region = $region
                country = if ($region -eq "國內") { "台灣" } else { "國際" }
                city = if ($region -eq "國內") { if ($isKaohsiung) { "高雄" } else { "台北" } } else { "依官網公告" }
                venue = "請見官方公告連結"
                address = if ($region -eq "國內") { if ($isKaohsiung) { "高雄市前鎮區成功二路 39 號" } else { "台北市南港區經貿二路 1 號" } } else { "依官網公告" }
                lat = if ($region -eq "國內") { if ($isKaohsiung) { 22.6079 } else { 25.0566 } } else { $null }
                lng = if ($region -eq "國內") { if ($isKaohsiung) { 120.2997 } else { 121.6177 } } else { $null }
                startDate = $isoDate
                endDate = $isoDate
                openTime = "10:00"
                closeTime = "18:00"
                recommendedHours = 3.0
                openingHours = "依主辦單位最新公告"
                categories = $cats
                organizer = "自動排程探索"
                highlights = if ($desc.Length -gt 240) { $desc.Substring(0, 240) } else { $desc }
                tags = @("每3日自動抓取") + $cats
                transit = [PSCustomObject]@{
                    metro = if ($region -eq "國內") { "依展館捷運站或輕軌指標步行抵達。" } else { "依主辦單位官網最新交通指引。" }
                    rail = if ($region -eq "國內") { "可搭高鐵／台鐵轉乘捷運抵達展館。" } else { "可查詢當地中央車站轉乘資訊。" }
                    airport = "依展館所在城市機場快線或接駁車公告。"
                    driving = "依展館周邊停車指引。"
                }
                url = $node.link
                source = "Google News RSS 自動展覽篩選"
                verified = $false
                updatedAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
            }

            $MergedMap[$id] = $newExpo
            [void]$SeenKeys.Add($key)
            $NewCount++
        }
    } catch {
        Write-Warning "RSS 抓取失敗 ($($qObj.Q)): $_"
    }
}

$Sorted = @($MergedMap.Values | Sort-Object -Property startDate)
$NowStr = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
$Interval = if ($Data.meta.intervalDays) { [int]$Data.meta.intervalDays } else { 3 }
$NextStr = (Get-Date).AddDays($Interval).ToString("yyyy-MM-ddTHH:mm:sszzz")

$Data.meta.lastUpdated = $NowStr
$Data.meta.nextScheduledUpdate = $NextStr
$Data.meta.lastFetchStats = [PSCustomObject]@{
    fetchedCount = $Sorted.Count
    newAdded = $NewCount
    filteredOutNonExpo = $FilteredOut
}
$Data.exhibitions = $Sorted

$JsonOut = $Data | ConvertTo-Json -Depth 10
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($JsonPath, $JsonOut + "`n", $Utf8NoBom)

$JsContent = "// Auto-generated fallback bundle for local file:// viewing & offline support.`n" +
             "// Updated automatically every 3 days by scripts/update_local.ps1.`n" +
             "window.__EXHIBITIONS_DATA__ = $JsonOut;`n"
[System.IO.File]::WriteAllText($JsPath, $JsContent, $Utf8NoBom)

Write-Host "✅ 更新完成：共 $($Sorted.Count) 檔展覽，本次新增 $NewCount 檔，排除 $FilteredOut 篇非展覽內容。"
