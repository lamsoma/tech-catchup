#!/usr/bin/env python3
"""GitHub Issue（stock / book ラベル）を data/stocks.json / data/books.json に保存する。

モード:
    (既定)      Issue を処理 → 結果ファイルを書き出し → JSON に反映
    --apply     結果ファイルを最新の JSON に再反映（push 競合時のリトライ用。Gemini は再実行しない）
    --finalize  Issue に結果をコメントしてクローズ（push 成功後に実行）

ローカル確認:
    python scripts/process_issue.py --event sample_event.json --kind stock --dry-run
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

import requests

from common import (
    HTTP_TIMEOUT, ROOT, USER_AGENT, GeminiClient,
    clean_text, load_json, log, make_id, normalize_url, now_iso, save_json,
)

FILES = {"stock": "stocks.json", "book": "books.json"}
ARTICLE_LIMIT = 12000
NO_RESPONSE = "_No response_"
URL_RE = re.compile(r"https?://[^\s<>\"'`\]\)）」』]+")
BULLET_RE = re.compile(r"^\s*(?:[-*+]\s+|[・•]\s*|\d+[.)．]\s+)(?:\[[ xX]\]\s*)?(.+?)\s*$")
HASHTAG_RE = re.compile(r"(?:^|\s)#([^\s#]+)")


class UserError(Exception):
    """Issue の書き方に起因するエラー（コメントでユーザーに伝える）。"""


# ---------------------------------------------------------------- GitHub API
class GitHub:
    def __init__(self) -> None:
        self.repo = os.environ.get("GITHUB_REPOSITORY", "")
        self.token = os.environ.get("GITHUB_TOKEN", "")

    @property
    def enabled(self) -> bool:
        return bool(self.repo and self.token)

    def _request(self, method: str, path: str, payload: dict) -> None:
        r = requests.request(
            method, f"https://api.github.com/repos/{self.repo}{path}", json=payload, timeout=HTTP_TIMEOUT,
            headers={"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
                     "X-GitHub-Api-Version": "2022-11-28"},
        )
        r.raise_for_status()

    def comment(self, number: int, body: str) -> None:
        if not self.enabled:
            print(f"[comment #{number}]\n{body}")
            return
        self._request("POST", f"/issues/{number}/comments", {"body": body})

    def close(self, number: int) -> None:
        if not self.enabled:
            print(f"[close #{number}]")
            return
        self._request("PATCH", f"/issues/{number}", {"state": "closed", "state_reason": "completed"})


def pages_url() -> str:
    owner, _, repo = os.environ.get("GITHUB_REPOSITORY", "").partition("/")
    if not owner:
        return ""
    if repo.lower() == f"{owner.lower()}.github.io":
        return f"https://{owner}.github.io/"
    return f"https://{owner}.github.io/{repo}/"


# ---------------------------------------------------------------- parsing helpers
def parse_sections(body: str) -> dict[str, str]:
    """Issue Forms の本文（### 見出し + 値）を {見出し: 値} に分解。見出しが無ければ空 dict。"""
    sections: dict[str, str] = {}
    current, buf = None, []
    for line in body.splitlines():
        m = re.match(r"^#{2,4}\s+(.+?)\s*$", line)
        if m:
            if current is not None:
                sections[current] = "\n".join(buf).strip()
            current, buf = m.group(1), []
        else:
            buf.append(line)
    if current is not None:
        sections[current] = "\n".join(buf).strip()
    return {k: ("" if v == NO_RESPONSE else v) for k, v in sections.items()}


def parse_tags(text: str) -> list[str]:
    tags = [t.strip().lstrip("#") for t in re.split(r"[,、，\n]", text or "")]
    tags += HASHTAG_RE.findall(text or "")
    out, seen = [], set()
    for t in tags:
        t = t.strip().lstrip("#")
        if t and t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


def parse_learnings(text: str) -> list[str]:
    bullets: list[str] = []
    plain: list[str] = []
    for line in (text or "").splitlines():
        stripped = line.strip()
        if not stripped or stripped == NO_RESPONSE or stripped.startswith("#"):
            continue
        stripped = HASHTAG_RE.sub("", stripped).strip()
        if not stripped or re.fullmatch(r"[-*+・•]|\d+[.)．]", stripped):  # 空の箇条書き行
            continue
        m = BULLET_RE.match(stripped)
        if m:
            bullets.append(m.group(1))
        elif bullets:
            bullets[-1] += " " + stripped  # 折り返し行は直前の箇条書きに連結
        else:
            plain.append(stripped)
    return bullets or plain


def split_book_title(title: str) -> tuple[str, str]:
    parts = re.split(r"\s*(?:／|｜|\||\s/\s)\s*", title, maxsplit=1)
    book = parts[0].strip()
    chapter = parts[1].strip() if len(parts) > 1 else ""
    return book, chapter


# ---------------------------------------------------------------- article fetch
def fetch_article(url: str) -> dict:
    """Jina Reader で本文を Markdown 取得。失敗したら直接 HTML を取得して簡易抽出。"""
    headers = {"User-Agent": USER_AGENT, "Accept": "text/plain"}
    if os.environ.get("JINA_API_KEY"):
        headers["Authorization"] = f"Bearer {os.environ['JINA_API_KEY']}"
    try:
        r = requests.get(f"https://r.jina.ai/{url}", headers=headers, timeout=60)
        r.raise_for_status()
        text = r.text
        m = re.search(r"^Title:\s*(.+)$", text, re.M)
        idx = text.find("Markdown Content:")
        content = (text[idx + len("Markdown Content:"):] if idx >= 0 else text).strip()
        if content:
            return {"title": m.group(1).strip() if m else "", "content": content[:ARTICLE_LIMIT], "via": "jina"}
    except requests.RequestException as e:
        log(f"Jina Reader 失敗: {e}")

    try:
        r = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=HTTP_TIMEOUT)
        r.raise_for_status()
        if not r.encoding or r.encoding.lower() == "iso-8859-1":
            r.encoding = r.apparent_encoding
        page = r.text
        m = (re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)', page, re.I)
             or re.search(r"<title[^>]*>(.*?)</title>", page, re.I | re.S))
        body = re.sub(r"<(script|style|noscript)[^>]*>.*?</\1>", " ", page, flags=re.I | re.S)
        return {"title": clean_text(m.group(1)) if m else "", "content": clean_text(body, ARTICLE_LIMIT), "via": "direct"}
    except requests.RequestException as e:
        log(f"直接取得も失敗: {e}")
    return {"title": "", "content": "", "via": "none"}


# ---------------------------------------------------------------- handlers
def build_stock(issue: dict, use_gemini: bool) -> tuple[dict, list[str]]:
    body = issue.get("body") or ""
    issue_title = re.sub(r"^\[stock\]\s*", "", issue.get("title") or "", flags=re.I).strip()
    sections = parse_sections(body)
    is_form = "URL" in sections

    url_source = sections["URL"] if is_form else body
    urls = URL_RE.findall(url_source) or URL_RE.findall(issue_title)
    if not urls:
        raise UserError("本文に URL が見つかりませんでした。URL を書いて `stock` ラベルを付け直してください。")
    url = urls[0].rstrip(".,;:!?、。")

    if is_form:
        note = sections.get("メモ", "")
    else:
        note = body.replace(url, "", 1)
        note = "\n".join(l for l in note.splitlines() if l.strip() not in ("", "-", "*", "<>")).strip()

    warnings: list[str] = []
    article = fetch_article(url)
    fallback_title = issue_title if issue_title and not URL_RE.fullmatch(issue_title) else ""
    title = article["title"] or fallback_title or url
    if article["via"] == "none":
        warnings.append("記事本文を取得できませんでした（タイトル等のみで保存）。")

    digest = {"summary": "", "relevance": "", "tags": []}
    if not use_gemini:
        warnings.append("GEMINI_API_KEY が無いため要約をスキップしました。")
    elif article["content"] or title != url:
        try:
            digest = GeminiClient().digest_one({
                "title": title, "content": article["content"] or note, "source": urlsplit(url).netloc,
            })
        except Exception as e:
            warnings.append(f"要約に失敗しました: {e}")

    entry = {
        "id": make_id(f"stock:{normalize_url(url)}"),
        "url": url,
        "title": title,
        "note": note,
        "summary": digest["summary"],
        "relevance": digest["relevance"],
        "tags": digest["tags"],
        "issue_number": issue["number"],
        "issue_url": issue.get("html_url", ""),
        "added_at": now_iso(),
    }
    return entry, warnings


def build_book(issue: dict) -> tuple[dict, list[str]]:
    raw_title = re.sub(r"^\[book\]\s*", "", issue.get("title") or "", flags=re.I).strip()
    if not raw_title:
        raise UserError("Issue タイトルに「書籍名 / 章名」を入れてください。")
    book, chapter = split_book_title(raw_title)

    body = issue.get("body") or ""
    sections = parse_sections(body)
    if "学び" in sections:
        learnings = parse_learnings(sections["学び"])
        tags = parse_tags(sections.get("タグ", "")) + [t for t in HASHTAG_RE.findall(sections["学び"])]
        memo = sections.get("メモ", "")
    else:
        learnings = parse_learnings(body)
        tags = HASHTAG_RE.findall(body)
        memo = ""
    if not learnings:
        raise UserError("本文に学び（箇条書き）が見つかりませんでした。")

    entry = {
        "id": make_id(f"book:{issue['number']}"),
        "book": book,
        "chapter": chapter,
        "title": raw_title,
        "learnings": learnings,
        "tags": parse_tags("\n".join(tags)),
        "issue_number": issue["number"],
        "issue_url": issue.get("html_url", ""),
        "added_at": now_iso(),
    }
    if memo:
        entry["memo"] = memo
    return entry, []


def build_message(kind: str, entry: dict, warnings: list[str]) -> str:
    lines: list[str] = []
    if kind == "stock":
        lines += [f"✅ **My Stock** に保存しました: [{entry['title']}]({entry['url']})", ""]
        if entry["summary"]:
            lines += [f"> {s}" for s in entry["summary"].splitlines()] + [""]
        if entry["relevance"]:
            lines += [f"💡 {entry['relevance']}", ""]
    else:
        head = entry["book"] + (f" / {entry['chapter']}" if entry["chapter"] else "")
        lines += [f"✅ **Reading Notes** に保存しました: {head}（学び {len(entry['learnings'])} 件）", ""]
    if entry.get("tags"):
        lines += ["🏷️ " + " ".join(f"`{t}`" for t in entry["tags"]), ""]
    for w in warnings:
        lines.append(f"⚠️ {w}")
    if pages_url():
        lines += ["", f"ダッシュボード: {pages_url()}#{'stock' if kind == 'stock' else 'books'}"]
    return "\n".join(lines).strip()


# ---------------------------------------------------------------- modes
def result_path() -> Path:
    if os.environ.get("ISSUE_RESULT_PATH"):
        return Path(os.environ["ISSUE_RESULT_PATH"])
    return Path(os.environ.get("RUNNER_TEMP") or ROOT) / ".issue_result.json"


def apply_result(result: dict) -> None:
    kind, entry = result["kind"], result["entry"]
    items = load_json(FILES[kind])

    def same(item: dict) -> bool:
        if item.get("issue_number") == entry["issue_number"]:
            return True
        return kind == "stock" and normalize_url(item.get("url", "")) == normalize_url(entry["url"])

    items = [entry] + [i for i in items if not same(i)]
    save_json(FILES[kind], items)
    log(f"{FILES[kind]} に保存しました（{len(items)} 件）")


def detect_kind(event: dict, cli_kind: str | None) -> str | None:
    candidates = [cli_kind, os.environ.get("ISSUE_LABEL"), (event.get("label") or {}).get("name")]
    candidates += [l.get("name") for l in event.get("issue", {}).get("labels", [])]
    return next((c for c in candidates if c in FILES), None)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--event", help="イベント JSON（既定: $GITHUB_EVENT_PATH）")
    parser.add_argument("--kind", choices=list(FILES), help="stock / book（既定: ラベルから判定）")
    parser.add_argument("--apply", action="store_true", help="結果ファイルを JSON に再反映")
    parser.add_argument("--finalize", action="store_true", help="Issue にコメントしてクローズ")
    parser.add_argument("--dry-run", action="store_true", help="保存・コメントせず結果を表示")
    args = parser.parse_args()

    if args.apply or args.finalize:
        result = json.loads(result_path().read_text(encoding="utf-8"))
        if args.apply:
            apply_result(result)
        else:
            gh = GitHub()
            gh.comment(result["issue_number"], result["message"])
            gh.close(result["issue_number"])
        return 0

    event_path = args.event or os.environ.get("GITHUB_EVENT_PATH")
    if not event_path:
        log("--event か GITHUB_EVENT_PATH が必要です")
        return 2
    event = json.loads(Path(event_path).read_text(encoding="utf-8"))
    issue = event["issue"]
    kind = detect_kind(event, args.kind)
    if not kind:
        log("stock / book ラベルが無いため何もしません")
        return 0

    gh = GitHub()
    try:
        if kind == "stock":
            entry, warnings = build_stock(issue, use_gemini=bool(os.environ.get("GEMINI_API_KEY")))
        else:
            entry, warnings = build_book(issue)
    except UserError as e:
        if not args.dry_run:
            gh.comment(issue["number"], f"⚠️ {e}")
        log(str(e))
        return 1
    except Exception as e:
        if not args.dry_run:
            gh.comment(issue["number"], f"⚠️ 処理中にエラーが発生しました: `{e}`\n\nラベルを付け直すと再実行できます。")
        raise

    result = {
        "kind": kind,
        "issue_number": issue["number"],
        "entry": entry,
        "message": build_message(kind, entry, warnings),
    }
    if args.dry_run:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    result_path().write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    apply_result(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
