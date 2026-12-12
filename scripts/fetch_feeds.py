#!/usr/bin/env python3
"""arXiv / Zenn / AWS What's New から新着を取得し、Gemini で要約して data/feeds.json に追記する。

使い方:
    python scripts/fetch_feeds.py            # 取得 → 要約 → 保存
    python scripts/fetch_feeds.py --dry-run  # 取得のみ（Gemini 呼び出し・保存なし）

環境変数:
    GEMINI_API_KEY      必須（--dry-run 時は不要）
    GEMINI_MODEL        既定 gemini-3.5-flash-lite
    PER_SOURCE_LIMIT    ソースごとの取得件数（既定 10）
    MAX_NEW_ITEMS       1回の実行で要約する最大件数（既定 30）
    BATCH_SIZE          1リクエストでまとめて要約する件数（既定 10）
    MAX_FEED_ITEMS      feeds.json に保持する最大件数（既定 1000）
"""
from __future__ import annotations

import argparse
import os
import re
from datetime import datetime, timezone
from itertools import zip_longest

import feedparser
import requests

from common import (
    HTTP_TIMEOUT, JST, USER_AGENT, GeminiClient, RateLimitError,
    clean_text, env_int, load_json, log, make_id, normalize_url, now_iso, save_json,
)

FEEDS_FILE = "feeds.json"
PER_SOURCE_LIMIT = env_int("PER_SOURCE_LIMIT", 10)
MAX_NEW_ITEMS = env_int("MAX_NEW_ITEMS", 30)
BATCH_SIZE = env_int("BATCH_SIZE", 10)
MAX_FEED_ITEMS = env_int("MAX_FEED_ITEMS", 1000)
CONTENT_LIMIT = 2500  # 1記事あたり LLM に渡す最大文字数

SOURCES = [
    {
        "name": "arXiv",
        "kind": "arxiv",
        "url": "https://export.arxiv.org/api/query?search_query=cat:cs.CL+OR+cat:cs.AI"
               "&sortBy=submittedDate&sortOrder=descending&max_results={limit}",
    },
    {"name": "Zenn", "kind": "rss", "url": "https://zenn.dev/feed"},
    {"name": "AWS", "kind": "rss", "url": "https://aws.amazon.com/about-aws/whats-new/recent/feed/"},
]


def parse_date(entry) -> str | None:
    for key in ("published_parsed", "updated_parsed"):
        t = entry.get(key)
        if t:
            return datetime(*t[:6], tzinfo=timezone.utc).astimezone(JST).isoformat(timespec="seconds")
    return None


def canonical_url(url: str, kind: str) -> str:
    if kind == "arxiv":
        url = url.replace("http://", "https://", 1)
        url = re.sub(r"v\d+$", "", url)  # バージョン違いを同一視
    return normalize_url(url)


def fetch_source(src: dict) -> list[dict]:
    resp = requests.get(src["url"].format(limit=PER_SOURCE_LIMIT),
                        headers={"User-Agent": USER_AGENT}, timeout=HTTP_TIMEOUT)
    resp.raise_for_status()
    parsed = feedparser.parse(resp.content)
    items = []
    for e in parsed.entries[:PER_SOURCE_LIMIT]:
        link = e.get("link") or e.get("id")
        title = clean_text(e.get("title"))
        if not link or not title:
            continue
        item = {
            "url": canonical_url(link, src["kind"]),
            "title": title,
            "source": src["name"],
            "published": parse_date(e),
            "content": clean_text(e.get("summary") or e.get("description"), CONTENT_LIMIT),
        }
        if src["kind"] == "arxiv":
            item["authors"] = [a["name"] for a in e.get("authors", []) if a.get("name")][:5]
        items.append(item)
    return items


def interleave(lists: list[list[dict]]) -> list[dict]:
    """各ソースから交互に取り出す（上限で1ソースに偏らないように）。"""
    return [x for group in zip_longest(*lists) for x in group if x is not None]


def build_entry(item: dict, digest: dict, fetched_at: str) -> dict:
    entry = {
        "id": make_id(item["url"]),
        "url": item["url"],
        "title": item["title"],
        "source": item["source"],
        "published": item["published"],
        "fetched_at": fetched_at,
        "summary": digest["summary"],
        "relevance": digest["relevance"],
        "tags": digest["tags"],
    }
    if item.get("authors"):
        entry["authors"] = item["authors"]
    return entry


def write_step_summary(lines: list[str]) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="取得のみ行い、要約・保存しない")
    args = parser.parse_args()

    feeds = load_json(FEEDS_FILE)
    seen = {normalize_url(f.get("url", "")) for f in feeds}

    per_source: list[list[dict]] = []
    report = ["## Daily fetch", "", "| source | fetched | new |", "|---|---|---|"]
    for src in SOURCES:
        try:
            items = fetch_source(src)
        except Exception as e:  # 1ソースの失敗で全体を止めない
            log(f"[{src['name']}] 取得失敗: {e}")
            report.append(f"| {src['name']} | error | - |")
            continue
        new = []
        for it in items:
            if it["url"] not in seen:
                seen.add(it["url"])
                new.append(it)
        log(f"[{src['name']}] {len(items)} 件取得 / 新着 {len(new)} 件")
        report.append(f"| {src['name']} | {len(items)} | {len(new)} |")
        per_source.append(new)

    candidates = interleave(per_source)[:MAX_NEW_ITEMS]

    if args.dry_run:
        for c in candidates:
            print(f"- [{c['source']}] {c['title']}\n  {c['url']}")
        return 0
    if not candidates:
        log("新着なし")
        write_step_summary(report + ["", "新着なし"])
        return 0

    gemini = GeminiClient()
    fetched_at = now_iso()
    added: list[dict] = []
    for start in range(0, len(candidates), BATCH_SIZE):
        batch = candidates[start:start + BATCH_SIZE]
        log(f"要約中: {start + 1}〜{start + len(batch)} / {len(candidates)} 件 (model={gemini.model})")
        try:
            digests = gemini.digest_batch(batch)
        except RateLimitError as e:
            log(f"レート制限のため中断します（未処理分は次回に持ち越し）: {e}")
            break
        except Exception as e:
            log(f"バッチ要約に失敗（次回再試行）: {e}")
            continue
        for i, item in enumerate(batch):
            if i in digests:
                added.append(build_entry(item, digests[i], fetched_at))
            else:
                log(f"  要約が返らなかったためスキップ（次回再試行）: {item['title']}")

    if added:
        feeds = added + feeds
        feeds.sort(key=lambda f: (f.get("fetched_at") or "", f.get("published") or ""), reverse=True)
        save_json(FEEDS_FILE, feeds[:MAX_FEED_ITEMS])
    log(f"{len(added)} 件を feeds.json に追加しました")
    write_step_summary(report + ["", f"**{len(added)} / {len(candidates)} 件を追加**"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
