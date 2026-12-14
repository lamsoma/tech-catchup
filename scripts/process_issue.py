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
import unicodedata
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
# Issue テンプレートの欄名。本文中の「## 見出し」（SKILL.md など）を欄の区切りと誤認しないよう、
# フォーム形式の本文ではこれらの見出しだけで分割する
FORM_LABELS = {"書籍名", "章タイトル", "学び", "自分の考え", "タグ", "メモ", "URL"}


def parse_sections(body: str) -> dict[str, str]:
    """Issue Forms の本文（### 見出し + 値）を {見出し: 値} に分解。見出しが無ければ空 dict。
    フォームの欄名の見出しがあれば、それ以外の見出しは欄の中身として扱う。"""
    lines = body.splitlines()
    heads = [re.match(r"^#{2,4}\s+(.+?)\s*$", l) for l in lines]
    form = any(m and m.group(1) in FORM_LABELS for m in heads)
    sections: dict[str, str] = {}
    current, buf = None, []
    for line, m in zip(lines, heads):
        if m and (not form or (line.startswith("### ") and m.group(1) in FORM_LABELS)):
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


ORDERED_RE = re.compile(r"^\s*\d+[.)．]\s")


RICH_RE = re.compile(r"^(?:#{1,6}\s|```|~~~|\|.*\|\s*$|>\s?)")


def is_rich_markdown(text: str) -> bool:
    """見出し・コード・表・引用・frontmatter を含む（＝箇条書きだけではない）Markdown か。"""
    lines = [l for l in (text or "").splitlines() if l.strip()]
    if lines and lines[0].strip() == "---" and any(l.strip() == "---" for l in lines[1:]):
        return True  # SKILL.md などの frontmatter
    return any(RICH_RE.match(l.lstrip()) for l in lines)


def normalize_markdown(text: str) -> str:
    """Markdown を原文のまま保存する（行末の空白と、3 行以上続く空行だけ整える）。"""
    lines = [l.rstrip() for l in (text or "").replace("\r\n", "\n").split("\n")]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def parse_learnings(text: str) -> list[str]:
    """箇条書きを、入れ子の深さを保った正規化済みの行（"  " × 深さ + "- " または "1. " + 本文）のリストにする。
    インデント幅（2・3・4 スペースやタブ）は問わず、相対的な深さで判定する。
    中身の無い箇条書き行は捨てる（その子は深さを保ったまま残す）。折り返し行は直前の項目に連結する。"""
    bullets: list[list] = []  # [深さ, 番号付きか, 本文]
    plain: list[str] = []
    indents: list[int] = []
    for line in (text or "").splitlines():
        line = line.replace("\t", "    ").replace("　", "  ")
        stripped = line.strip()
        if not stripped or stripped == NO_RESPONSE or stripped.startswith("#"):
            continue
        m = BULLET_RE.match(line)
        if m:
            width = len(line) - len(line.lstrip())
            while indents and width < indents[-1]:
                indents.pop()
            if not indents or width > indents[-1]:
                indents.append(width)
            body = HASHTAG_RE.sub("", m.group(1)).strip()
            if body:
                bullets.append([len(indents) - 1, bool(ORDERED_RE.match(line)), body])
            continue
        stripped = HASHTAG_RE.sub("", stripped).strip()
        if not stripped or re.fullmatch(r"[-*+・•]|\d+[.)．]", stripped):  # 空の箇条書き行
            continue
        if bullets:
            bullets[-1][2] += " " + stripped  # 折り返し行は直前の箇条書きに連結
        else:
            plain.append(stripped)
    if not bullets:
        return [f"- {p}" for p in plain]
    # 先頭が深い位置から始まる場合などに備え、深さの飛びを詰める（親より 2 段以上深くしない）
    out, prev = [], -1
    for depth, ordered, body in bullets:
        depth = min(depth, prev + 1)
        prev = depth
        out.append("  " * depth + ("1. " if ordered else "- ") + body)
    return out


WHOLE_BOOK = "全体メモ"
BOOK_QUOTED_RE = re.compile(r"^\s*[『「]([^』」]+)[』」]\s*(.*)$")
BOOK_SEP_RE = re.compile(r"\s*(?:／|｜|\||\s+/\s+|\s+[-–—－]\s+)\s*")
LEADING_SEP_RE = re.compile(r"^\s*(?:[-–—－/／|｜:：]\s*)+")


def split_book_title(title: str) -> tuple[str, str]:
    """「『書籍名』 - 第X章: 章タイトル」「書籍名 / 章タイトル」を (書籍名, 章タイトル) に分割。
    区切りが無い場合は全体を書籍名とし、章タイトルは「全体メモ」とする。"""
    m = BOOK_QUOTED_RE.match(title)
    if m:
        book, chapter = m.group(1), LEADING_SEP_RE.sub("", m.group(2))
    else:
        parts = BOOK_SEP_RE.split(title, maxsplit=1)
        book = parts[0].strip("『』「」 ")
        chapter = parts[1] if len(parts) > 1 else ""
    return book.strip(), chapter.strip() or WHOLE_BOOK


KANJI_NUM = {c: i for i, c in enumerate("〇一二三四五六七八九")}


def _kanji_to_int(s: str) -> int | None:
    """十・百までの簡易漢数字（例: 十二, 二十, 百五）を整数に。"""
    if not s or any(c not in KANJI_NUM and c not in "十百" for c in s):
        return None
    total, num = 0, 0
    for c in s:
        if c in KANJI_NUM:
            num = KANJI_NUM[c]
        else:
            total += (num or 1) * (10 if c == "十" else 100)
            num = 0
    return total + num


def chapter_order(chapter: dict) -> tuple:
    """章の並び順: 全体メモ → 章番号順 → 番号なし（作成日順）。"""
    title = unicodedata.normalize("NFKC", chapter.get("chapter_title", ""))
    if title == WHOLE_BOOK:
        return (0, 0, "")
    m = (re.search(r"第\s*(\d+|[〇一二三四五六七八九十百]+)\s*[章部回講]", title)
         or re.match(r"\s*(?:chapter|ch\.?|part)\s*(\d+)", title, re.I)
         or re.match(r"\s*(\d+)(?:\s*章|[.:：\s]|$)", title))
    n = None
    if m:
        n = int(m.group(1)) if m.group(1).isdigit() else _kanji_to_int(m.group(1))
    if n is not None:
        return (1, n, chapter.get("created_at", ""))
    return (2, 0, chapter.get("created_at", ""))


def book_key(title: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", title)).lower()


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
    body = issue.get("body") or ""
    sections = parse_sections(body)

    # Issue フォームの「書籍名」「章タイトル」欄を優先し、空ならタイトルから読み取る
    form_book = (sections.get("書籍名") or "").strip().strip("『』「」 ")
    if form_book:
        book, chapter = form_book, (sections.get("章タイトル") or "").strip() or WHOLE_BOOK
    else:
        if not raw_title:
            raise UserError("「書籍名」欄に書籍名を入れるか、Issue タイトルを「『書籍名』 - 第X章: 章タイトル」の形式にしてください。")
        book, chapter = split_book_title(raw_title)
    if not book:
        raise UserError("書籍名を読み取れませんでした。「書籍名」欄に入力してください。")
    learnings_src = sections["学び"] if "学び" in sections else body
    rich = is_rich_markdown(learnings_src)
    if "学び" in sections:
        memo = sections.get("メモ", "")
        thought = sections.get("自分の考え", "")
        tags = parse_tags(sections.get("タグ", ""))
    else:
        memo = thought = ""
        tags = []
    if rich:
        # 見出しや段落を含む Markdown（SKILL.md など）は原文のまま保存し、ダッシュボードで Markdown として表示する
        content = normalize_markdown(learnings_src)
    else:
        content = "\n".join(parse_learnings(learnings_src))
        tags += HASHTAG_RE.findall(learnings_src)
    if not content:
        raise UserError("本文に学び（箇条書き）が見つかりませんでした。")

    # 章1件分。books.json へは apply_book で書籍単位にマージする
    entry = {
        "id": make_id(f"book:{issue['number']}"),
        "book_title": book,
        "chapter_title": chapter,
        "content": content,
        "tags": parse_tags("\n".join(tags)),
        "created_at": today(),
        "issue_number": issue["number"],
        "issue_url": issue.get("html_url", ""),
    }
    if rich:
        entry["format"] = "markdown"
    if memo:
        entry["memo"] = memo
    if thought:
        entry["thought"] = thought
    return entry, []


def today() -> str:
    return now_iso()[:10]


def migrate_books(items: list[dict]) -> list[dict]:
    """旧形式（1 Issue = 1 レコード）の books.json を書籍単位の形式に変換する。"""
    books: list[dict] = []
    for item in items:
        if "chapters" in item:
            books.append(item)
            continue
        if "book" not in item:
            continue
        chapter = {
            "id": item.get("id") or make_id(f"book:{item.get('issue_number')}"),
            "book_title": item["book"],
            "chapter_title": item.get("chapter") or WHOLE_BOOK,
            "content": "\n".join(f"- {l}" for l in item.get("learnings", [])),
            "tags": item.get("tags", []),
            "created_at": (item.get("added_at") or today())[:10],
            "issue_number": item.get("issue_number"),
            "issue_url": item.get("issue_url", ""),
        }
        if item.get("memo"):
            chapter["memo"] = item["memo"]
        books = merge_chapter(books, chapter)
    return books


def merge_chapter(books: list[dict], chapter: dict) -> list[dict]:
    """章を該当書籍に追加・更新する。同じ Issue の章、または同じ書籍の同名の章は置き換える。"""
    chapter = dict(chapter)
    book_title = chapter.pop("book_title")
    key = book_key(book_title)
    created_at = None

    # 同じ Issue の章は（書籍名を変えて再処理した場合も含め）いったん取り除く
    for b in books:
        for c in b["chapters"]:
            if c.get("issue_number") is not None and c.get("issue_number") == chapter.get("issue_number"):
                created_at = created_at or c.get("created_at")
        b["chapters"] = [c for c in b["chapters"]
                         if c.get("issue_number") is None or c.get("issue_number") != chapter.get("issue_number")]

    book = next((b for b in books if book_key(b["book_title"]) == key), None)
    if book is None:
        book = {"id": make_id(f"book:{key}"), "book_title": book_title, "tags": [], "updated_at": "", "chapters": []}
        books.append(book)
    same_title = [c for c in book["chapters"] if c["chapter_title"] == chapter["chapter_title"]]
    for c in same_title:
        created_at = created_at or c.get("created_at")
    book["chapters"] = [c for c in book["chapters"] if c not in same_title]

    chapter["created_at"] = created_at or chapter["created_at"]
    book["chapters"].append(chapter)
    book["chapters"].sort(key=chapter_order)
    book["updated_at"] = max(today(), book.get("updated_at") or "")
    book["tags"] = parse_tags("\n".join(t for c in book["chapters"] for t in c.get("tags", [])))

    books = [b for b in books if b["chapters"]]
    for b in books:  # 章が減った書籍のタグも再計算
        b["tags"] = parse_tags("\n".join(t for c in b["chapters"] for t in c.get("tags", [])))
    books.sort(key=lambda b: b.get("updated_at") or "", reverse=True)
    return books


def build_message(kind: str, entry: dict, warnings: list[str]) -> str:
    lines: list[str] = []
    if kind == "stock":
        lines += [f"✅ **My Stock** に保存しました: [{entry['title']}]({entry['url']})", ""]
        if entry["summary"]:
            lines += [f"> {s}" for s in entry["summary"].splitlines()] + [""]
        if entry["relevance"]:
            lines += [f"💡 {entry['relevance']}", ""]
    else:
        if entry.get("format") == "markdown":
            what = "Markdown"
        else:
            what = f"学び {sum(1 for l in entry['content'].splitlines() if not l.startswith(' '))} 件"
        lines += [f"✅ **Reading Notes** に保存しました: 『{entry['book_title']}』 {entry['chapter_title']}（{what}）", ""]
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
    if kind == "book":
        books = merge_chapter(migrate_books(items), entry)
        save_json(FILES[kind], books)
        log(f"{FILES[kind]} に保存しました（{len(books)} 冊 / {sum(len(b['chapters']) for b in books)} 章）")
        return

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
