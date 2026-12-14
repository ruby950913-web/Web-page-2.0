#!/usr/bin/env python3
"""
Automated Exhibition Scraper (runs every 3 days via GitHub Actions or cron).
Uses Python standard library only (zero pip dependencies) for maximum reliability.
Strictly retains exhibition announcements across:
  - 輔具 (Assistive Technology)
  - 長照 (Long-term Care)
  - 遠距醫療 (Telemedicine / Telehealth)
  - 智慧醫療 (Smart Healthcare / Digital Health)
Updates both data/exhibitions.json and data/exhibitions.js.
"""

from __future__ import annotations

import hashlib
import html
import json
import re
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
JSON_PATH = ROOT_DIR / "data" / "exhibitions.json"
JS_PATH = ROOT_DIR / "data" / "exhibitions.js"

TAIPEI_TZ = timezone(timedelta(hours=8))

RSS_QUERIES = [
    ("國內", "台灣 輔具 長照 展覽 2027 OR 2026", "hl=zh-TW&gl=TW&ceid=TW:zh-Hant"),
    ("國內", "台灣 智慧醫療 遠距醫療 展覽 博覽會", "hl=zh-TW&gl=TW&ceid=TW:zh-Hant"),
    ("國內", "ATLife OR 台北國際照顧博覽會 OR 台灣醫療科技展 OR Medical Taiwan", "hl=zh-TW&gl=TW&ceid=TW:zh-Hant"),
    ("國外", "assistive technology rehabilitation expo trade fair 2027", "hl=en-US&gl=US&ceid=US:en"),
    ("國外", "telemedicine digital health smart healthcare exhibition 2027", "hl=en-US&gl=US&ceid=US:en"),
    ("國外", "MEDICA OR REHACARE OR HIMSS OR CareTEX OR WHX Dubai 2027", "hl=en-US&gl=US&ceid=US:en"),
]

EXPO_INCLUDE_RE = re.compile(
    r"(展覽|博覽會|大展|特展|展會|醫療展|照護展|輔具展|expo|exhibition|trade\s*fair|trade\s*show|medica|rehacare|himss|atlife|caretex|care\s*show|cares\s*expo)",
    re.IGNORECASE,
)

EXPO_EXCLUDE_RE = re.compile(
    r"(股價|盤中|漲停|跌停|財報|營收|法說會|徵才|判決|車禍|詐騙|股票|ETF)",
    re.IGNORECASE,
)


def strip_html(raw: str) -> str:
    text = html.unescape(raw or "")
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def infer_categories(text: str) -> list[str]:
    lower = text.lower()
    cats: list[str] = []
    if re.search(r"(輔具|復健|輪椅|義肢|無障礙|assistive|rehab|rehacare|exoskeleton|mobility)", lower):
        cats.append("輔具")
    if re.search(r"(長照|照護|銀髮|高齡|養老|介護|caretex|care show|cares expo|long-term care|elder)", lower):
        cats.append("長照")
    if re.search(r"(遠距|遠端|telemedicine|telehealth|remote patient|mhealth|虛擬醫療)", lower):
        cats.append("遠距醫療")
    if re.search(r"(智慧醫療|數位醫療|醫療科技|ai醫療|smart health|digital health|himss|medica|health it|whx)", lower):
        cats.append("智慧醫療")
    return cats or ["智慧醫療"]


def infer_region(text: str, default_region: str) -> tuple[str, str, str]:
    if re.search(r"(台灣|臺灣|台北|臺北|新北|桃園|台中|臺中|台南|臺南|高雄|南港|世貿|taiwan|taipei)", text, re.IGNORECASE):
        city = "高雄" if "高雄" in text else ("台中" if "台中" in text or "臺中" in text else "台北")
        return "國內", "台灣", city
    if re.search(r"(日本|東京|大阪|名古屋|福岡|仙台|japan|tokyo|osaka|nagoya)", text, re.IGNORECASE):
        return "國外", "日本", "日本主要展館"
    if re.search(r"(德國|杜塞道夫|germany|düsseldorf|dusseldorf|medica|rehacare)", text, re.IGNORECASE):
        return "國外", "德國", "杜塞道夫"
    if re.search(r"(美國|芝加哥|拉斯維加斯|usa|chicago|las vegas|himss)", text, re.IGNORECASE):
        return "國外", "美國", "美國"
    if re.search(r"(杜拜|阿聯|dubai|whx|arab health)", text, re.IGNORECASE):
        return "國外", "阿聯", "杜拜"
    return default_region, ("台灣" if default_region == "國內" else "國際"), ("台北" if default_region == "國內" else "依官網公告")


def infer_geo_and_transit(country: str, city: str) -> dict:
    if country == "台灣":
        if city == "高雄":
            return {
                "lat": 22.6079,
                "lng": 120.2997,
                "address": "高雄市前鎮區成功二路 39 號（高雄展覽館參考點）",
                "transit": {
                    "metro": "高雄輕軌 C8 高雄展覽館站步行 3 分鐘，或捷運紅線三多商圈站步行 10 分鐘。",
                    "rail": "高鐵左營站轉乘高雄捷運紅線至三多商圈站。",
                    "airport": "高雄小港機場搭捷運紅線約 15 分鐘直達三多商圈站。",
                    "driving": "國道 1 號高雄端下中山四路轉新光路至成功二路。",
                },
            }
        if city == "台中":
            return {
                "lat": 24.1618,
                "lng": 120.6469,
                "address": "台中市西屯區（依官網公告展館為準）",
                "transit": {
                    "metro": "台中捷運綠線沿線站點轉乘市區公車。",
                    "rail": "高鐵台中站轉乘捷運綠線或台鐵新烏日站轉乘。",
                    "airport": "台中清泉崗機場轉乘機場快線公車進入市區。",
                    "driving": "國道 1 號台中交流道下接台灣大道。",
                },
            }
        return {
            "lat": 25.0566,
            "lng": 121.6177,
            "address": "台北市南港區經貿二路 1 號（台北主要展館參考點）",
            "transit": {
                "metro": "捷運板南線／文湖線「南港展覽館站」或淡水信義線「台北101/世貿站」。",
                "rail": "高鐵／台鐵南港站或台北車站轉乘捷運直達。",
                "airport": "松山機場搭文湖線直達約 20 分鐘；桃園機場搭機捷轉板南線約 65 分鐘。",
                "driving": "國道 1 號／3 號接環東大道或市民大道前往展館停車場。",
            },
        }
    if country == "日本":
        return {
            "lat": 35.6298,
            "lng": 139.7942,
            "address": "Japan Exhibition Zone（依官網公告展館為準）",
            "transit": {
                "metro": "臨海線／百合海鷗號或當地地下鐵直達展館。",
                "rail": "JR 新幹線至主要車站轉乘市區電車。",
                "airport": "可搭乘機場利木津巴士或鐵路快線直達。",
                "driving": "首都高速／當地快速道路展館出口。",
            },
        }
    if country == "德國":
        return {
            "lat": 51.2611,
            "lng": 6.7406,
            "address": "Messe Düsseldorf / Germany（依官網公告為準）",
            "transit": {
                "metro": "地鐵 U78 / U79 直達展覽館站。",
                "rail": "中央車站（Hbf）轉乘地鐵約 15–20 分鐘。",
                "airport": "杜塞道夫機場搭 896 路公車約 10 分鐘直達。",
                "driving": "A44 高速公路 Messe 交流道。",
            },
        }
    return {
        "lat": None,
        "lng": None,
        "address": "請見官方公告連結",
        "transit": {
            "metro": "依主辦單位官網最新交通指引。",
            "rail": "可查詢展館所在城市中央車站轉乘資訊。",
            "airport": "依當地機場快線或接駁車公告。",
            "driving": "依展館周邊停車指引。",
        },
    }


def extract_date_iso(text: str) -> str | None:
    # Match YYYY-MM-DD or YYYY/MM/DD or YYYY年MM月DD日
    m = re.search(r"(202[6-8])[-/年](\d{1,2})[-/月](\d{1,2})", text)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    return None


def fetch_rss_items(default_region: str, query: str, locale_params: str) -> tuple[list[dict], int]:
    url = f"https://news.google.com/rss/search?q={urllib.parse.quote(query)}&{locale_params}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "MedCareExpoRadar/1.0 (+https://github.com/)"},
    )
    items: list[dict] = []
    filtered_out = 0
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            xml_bytes = resp.read()
        root = ET.fromstring(xml_bytes)
        for node in root.findall("./channel/item")[:15]:
            title = strip_html(node.findtext("title") or "")
            link = (node.findtext("link") or "").strip()
            desc = strip_html(node.findtext("description") or "")
            combined = f"{title} {desc}"

            if not EXPO_INCLUDE_RE.search(combined) or EXPO_EXCLUDE_RE.search(combined):
                filtered_out += 1
                continue

            region, country, city = infer_region(combined, default_region)
            cats = infer_categories(combined)
            extracted_date = extract_date_iso(combined)
            if not extracted_date:
                # Only ingest RSS articles into main list if they look strongly like a dated announcement,
                # or tag with current scan date + 30 days fallback? Better: skip undated news chatter!
                filtered_out += 1
                continue

            slug_hash = hashlib.sha1((title + extracted_date).encode("utf-8")).hexdigest()[:10]
            geo = infer_geo_and_transit(country, city)
            items.append(
                {
                    "id": f"auto-{slug_hash}",
                    "title": title,
                    "titleEn": "",
                    "region": region,
                    "country": country,
                    "city": city,
                    "venue": "請見官方公告連結",
                    "address": geo["address"],
                    "lat": geo["lat"],
                    "lng": geo["lng"],
                    "startDate": extracted_date,
                    "endDate": extracted_date,
                    "openTime": "10:00",
                    "closeTime": "18:00",
                    "recommendedHours": 3.0,
                    "openingHours": "依主辦單位最新公告",
                    "categories": cats,
                    "organizer": "自動排程探索",
                    "highlights": desc[:260] if desc else title,
                    "tags": ["每3日自動抓取", *cats],
                    "transit": geo["transit"],
                    "url": link,
                    "source": "Google News RSS 自動展覽篩選",
                    "verified": False,
                    "updatedAt": datetime.now(TAIPEI_TZ).isoformat(timespec="seconds"),
                }
            )
    except Exception as exc:
        print(f"[WARN] Failed RSS query '{query}': {exc}")
    return items, filtered_out


def normalize_key(item: dict) -> str:
    title_norm = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", (item.get("title") or "").lower())
    return f"{title_norm[:36]}|{item.get('startDate', '')}"


def main() -> None:
    if not JSON_PATH.exists():
        raise FileNotFoundError(f"Missing {JSON_PATH}")

    data = json.loads(JSON_PATH.read_text(encoding="utf-8"))
    existing: list[dict] = data.get("exhibitions", [])
    meta: dict = data.get("meta", {})

    merged: dict[str, dict] = {}
    seen_keys: set[str] = set()
    for ex in existing:
        merged[ex["id"]] = ex
        seen_keys.add(normalize_key(ex))

    total_new = 0
    total_filtered_out = 0
    for default_region, query, locale_params in RSS_QUERIES:
        fetched, filtered_out = fetch_rss_items(default_region, query, locale_params)
        total_filtered_out += filtered_out
        for item in fetched:
            k = normalize_key(item)
            if item["id"] not in merged and k not in seen_keys:
                merged[item["id"]] = item
                seen_keys.add(k)
                total_new += 1

    exhibitions_sorted = sorted(merged.values(), key=lambda x: x.get("startDate") or "9999-12-31")
    now_tw = datetime.now(TAIPEI_TZ)
    next_tw = now_tw + timedelta(days=int(meta.get("intervalDays", 3)))

    meta["lastUpdated"] = now_tw.isoformat(timespec="seconds")
    meta["nextScheduledUpdate"] = next_tw.isoformat(timespec="seconds")
    meta["lastFetchStats"] = {
        "fetchedCount": len(exhibitions_sorted),
        "newAdded": total_new,
        "filteredOutNonExpo": total_filtered_out,
    }

    output = {"meta": meta, "exhibitions": exhibitions_sorted}
    json_text = json.dumps(output, ensure_ascii=False, indent=2)
    JSON_PATH.write_text(json_text + "\n", encoding="utf-8")

    js_banner = (
        "// Auto-generated fallback bundle for local file:// viewing & offline support.\n"
        "// Do not edit manually; updated automatically every 3 days by scripts/fetch_exhibitions.py.\n"
        f"window.__EXHIBITIONS_DATA__ = {json_text};\n"
    )
    JS_PATH.write_text(js_banner, encoding="utf-8")

    print(
        f"[OK] Updated exhibitions: total={len(exhibitions_sorted)}, new={total_new}, "
        f"filtered_non_expo={total_filtered_out}, lastUpdated={meta['lastUpdated']}"
    )


if __name__ == "__main__":
    main()
