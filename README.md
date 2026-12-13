# 📡 Tech Catchup Dashboard

GitHub Pages + GitHub Actions + GitHub Issues で動く、個人用の技術キャッチアップ＆読書メモのダッシュボードです。サーバー不要・無料枠だけで運用できます。

| タブ | データ | 更新方法 |
|---|---|---|
| **Today's Feed** | `data/feeds.json` | 毎朝 6:17 JST（予備 7:47）に AI 関連の新着を収集し、Gemini で分類・採点・要約して 1 日 8〜9 本を掲載（AISF＝AI Software Factory・ガバナンス / ローカルLLM は「重点ウォッチ」として優先） |
| **My Stock** | `data/stocks.json` | `stock` ラベル付き Issue に URL を書く → 本文を取得して要約・タグ付け |
| **Reading Notes** | `data/books.json` | `book` ラベル付き Issue に学びを箇条書き → 書籍ごと・章ごとに整理して保存 |

```
.
├── index.html / assets/        フロントエンド（ビルド不要の静的 HTML/CSS/JS）
├── data/                       JSON データ（Actions が自動コミット）
├── scripts/
│   ├── common.py               JSON入出力・Gemini 呼び出し（共通）
│   ├── fetch_feeds.py          新着収集 → 分類・採点・要約 → 選別 → feeds.json
│   └── process_issue.py        Issue → stocks.json / books.json、コメント＆クローズ
└── .github/
    ├── workflows/
    │   ├── daily_fetch.yml     毎朝の収集 → コミット → デプロイ
    │   ├── issue_trigger.yml   Issue のラベル付与 → 保存 → コミット → クローズ → デプロイ
    │   └── deploy.yml          GitHub Pages へのデプロイ（上2つからも呼ばれる）
    └── ISSUE_TEMPLATE/         Stock / Book 用 Issue フォーム
```

---

## セットアップ

### 1. リポジトリを作成して push

GitHub で空のリポジトリ（例: `tech-catchup`）を作成し、このフォルダを push します。

```powershell
cd tech-catchup-dashboard
git init -b main
git add .
git commit -m "init: tech catchup dashboard"
git remote add origin https://github.com/<あなたのユーザー名>/tech-catchup.git
git push -u origin main
```

> ⚠️ **公開範囲に注意**: GitHub Free で Pages を使うにはリポジトリを **Public** にする必要があります。Public の場合、ストックしたメモや読書メモ、Issue の内容も誰でも見られます。非公開にしたい場合は GitHub Pro 以上でプライベートリポジトリ＋Pages を使ってください（その場合も Pages のサイト自体は公開されます）。

### 2. Gemini API キーを GitHub Secrets に登録

1. [Google AI Studio](https://aistudio.google.com/apikey) で API キーを発行
2. リポジトリの **Settings → Secrets and variables → Actions → Secrets タブ → New repository secret**
   - Name: `GEMINI_API_KEY`
   - Secret: 発行したキー

任意の設定（同じ画面）:

| 種類 | 名前 | 内容 |
|---|---|---|
| Secret | `JINA_API_KEY` | Jina Reader の API キー。無くても動作しますが、あるとレート制限が緩和されます |
| Variable | `GEMINI_MODEL` | 使用モデル（既定 `gemini-3.5-flash-lite`）。利用可能なモデルは時期により変わるため、404 が出たらエラーメッセージで案内されたモデル名に変更してください |
| Variable | `PER_SOURCE_LIMIT` | ソースごとの取得件数（既定 10） |
| Variable | `MAX_NEW_ITEMS` | 1回で Gemini に評価させる最大件数（既定 80） |
| Variable | `DAILY_MAX` | 1日に掲載する最大件数（既定 9） |
| Variable | `MIN_SCORE` | 掲載対象とする relevance_score の下限（既定 4） |
| Variable | `MUST_WATCH_MAX` | 1日に優先確保する重点ウォッチの上限（既定 6） |
| Variable | `PAPER_MAX_PER_DAY` | 1日に掲載する論文（arXiv）の上限（既定 1） |
| Variable | `GEMINI_FALLBACK_MODELS` | 混雑時などの代替モデル（カンマ区切り。未指定なら自動選択） |

### 3. GitHub Pages を有効化

**Settings → Pages → Build and deployment → Source** を **「GitHub Actions」** に変更します。

その後 **Actions タブ → 「Deploy Pages」 → Run workflow** で初回デプロイします（手順 1 の push 時に失敗していても、これで OK）。
公開 URL は `https://<ユーザー名>.github.io/<リポジトリ名>/` です。

### 4. ラベルを作成

**Issues → Labels → New label** で `stock` と `book` を作成します。GitHub CLI なら:

```powershell
gh label create stock --color 1f6feb --description "記事ストック"
gh label create book  --color 8250df --description "読書メモ"
```

### 5. 初回のフィード取得

**Actions → 「Daily Fetch」 → Run workflow** を実行。完了すると自動でコミット＆デプロイされ、Today's Feed に表示されます。以降は毎朝 6:17 JST に自動実行されます（GitHub の混雑で遅れた場合に備え、7:47 JST にも予備の実行があります。その日の枠が埋まっていれば何もしません）。

> Actions が `permission denied` で push に失敗する場合は **Settings → Actions → General → Workflow permissions** を「Read and write permissions」にしてください。

---

## 使い方

### いいね・自分の考え（同期の設定）

記事カードの **♡ いいね** と **💭 考えを書く**、本・章の **💭 考えを書く** は、リポジトリの `data/user.json` に保存され、スマホと PC で共有されます。端末ごとに一度だけ設定が必要です。

1. [Fine-grained token を作成](https://github.com/settings/personal-access-tokens/new)
   - Repository access: **Only select repositories** → このリポジトリのみ
   - Permissions → Repository permissions → **Contents: Read and write**
2. ダッシュボード右上の **⚙ 同期を設定** → トークンを貼り付けて「保存して接続」

- トークンはその端末のブラウザ（localStorage）にだけ保存され、リポジトリやページには含まれません。端末を手放すときは設定画面の「トークンを削除」と、GitHub 側でのトークン削除を行ってください。
- ⚠ リポジトリが Public の場合、`user.json` の内容（いいね・自分の考え）は誰でも閲覧できます。
- 2 台で同時に更新しても、後から保存した側が最新の内容を取り直して変更を重ねるため、相手の変更は消えません。
- ツールバーの **♡ いいね** で、いいねした記事だけを表示できます（フィードから流れた記事も、いいね時の内容で残ります）。
- **おすすめ**: いいねした記事のタグ・カテゴリ・ソースから好みを推定し、近い記事に「♥ 好みに近い」バッジを付けます。「もっと読む」もおすすめ順になり、毎朝の選別でも同じスコアの記事の中では好みに近いものを優先します。
- 本の章の「自分の考え」は、Book テンプレートの「自分の考え」欄からも書けます（ダッシュボードで編集するとそちらが優先されます）。

### もっと読む（Today's Feed）

その日の 9 本を読み終えたら、一覧の末尾にある **＋ もっと読む** で、評価済みの候補（スコア 4 以上で枠に入らなかった記事、`data/backlog.json`）を 5 件ずつ追加表示できます。Gemini を呼び直さないので待ち時間はありません。カテゴリ・ソースで絞り込んでいるときはその条件に合う候補から、論文よりニュース・技術記事を優先して追加します。追加分には「＋ 追加分」バッジが付き、追加した状態はブラウザに保存されます。候補は毎朝の取得で補充され、3 日で入れ替わります。

### 記事をストックする（My Stock）

- ダッシュボード右上の **＋ Stock** → URL とメモを入力して Issue 作成
- もしくは任意の Issue の本文に URL（＋メモ）を書いて `stock` ラベルを付ける

数十秒後、Actions が本文を取得（[Jina Reader](https://jina.ai/reader/)）→ Gemini で3行要約・実務接点・タグを生成 → `stocks.json` に保存 → Issue に結果をコメントしてクローズします。

**ブックマークレット**（今見ているページをワンクリックでストック）: 以下の `OWNER/REPO` を書き換えてブックマークの URL に登録します。

```
javascript:location.href='https://github.com/OWNER/REPO/issues/new?template=stock.yml&title='+encodeURIComponent('[stock] '+document.title)+'&url='+encodeURIComponent(location.href)
```

### 読書メモを書く（Reading Notes）

- **＋ Book**（📖 Book テンプレート。`book` ラベルが自動で付きます）→「書籍名」「章タイトル」「学び（箇条書き）」を入力
- 書籍名欄を空にした場合は、Issue タイトルの `『書籍名』 - 第X章: 章タイトル`（または `書籍名 / 章タイトル`）から読み取ります
- 同じ書籍の章は 1 冊のカードにまとまり、章番号順に並びます。章を書かずに書籍名だけにすると「全体メモ」として保存されます
- 同じ書籍・同じ章名で別の Issue を投稿すると、その章の内容が置き換わります
- テンプレートを使わない場合も、本文に `- ` / `* ` / `・` / `1.` の箇条書きを書いて `book` ラベルを付ければ OK
- 箇条書きはインデント（スペース 2〜4 個やタブ）で入れ子にでき、ダッシュボードでも入れ子で表示されます
- `#タグ` を書くかタグ欄に入力するとタグフィルタで絞り込めます

### 再処理したいとき

Issue を開き直してラベルを一度外し、付け直すと再実行されます（同じ Issue 番号のデータは上書き更新）。

### セキュリティ

`issue_trigger.yml` は **リポジトリオーナー自身がラベルを付けた場合のみ** 実行されます。公開リポジトリで第三者が Issue を立てても、データの書き込みや Gemini の API 枠消費は起きません。

---

## ローカルでの確認

Python 3.11+ が必要です。

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -r requirements.txt

# 取得のみ（Gemini を呼ばない）
python scripts/fetch_feeds.py --dry-run

# 実際に要約して data/feeds.json を更新
$env:GEMINI_API_KEY = "your-key"
python scripts/fetch_feeds.py

# フロントエンド確認（file:// では fetch できないためサーバー経由で開く）
python -m http.server 8000
# → http://localhost:8000/
```

Issue 処理のテスト（`sample_event.json` は GitHub の issues イベント形式。`issue.number / title / body / html_url` があれば動きます）:

```powershell
python scripts/process_issue.py --event sample_event.json --kind stock --dry-run
```

---

## 仕組みと運用メモ

- **収集ソース**（`scripts/fetch_feeds.py` の `SOURCES`）: 企業ニュース（OpenAI / Google DeepMind / Google AI / GitHub / AWS ML / NVIDIA / Hugging Face）、日本語の IT ニュース（ITmedia AI+ / Publickey）、技術記事（Zenn の LLM・AI・Claude Code・ローカルLLM トピック / Qiita / Simon Willison / Ollama）が中心です。論文は取りこぼし防止用に arXiv の AISF（AI Software Factory）系・ローカルLLM 系クエリを各 3 件だけ取得し、掲載は 1 日 1 本まで（`PAPER_MAX_PER_DAY`）にしています。AISF は、AI でソフトウェア開発プロセスそのものを仕組み化・自動化する話題（仕様駆動開発、実装→検証→レビューのパイプライン、AI 生成コードの品質保証・統制など）を指します。
- **選別**: Gemini が各記事に `category`（AI情勢・トレンド / エージェント・開発 / AISF・ガバナンス / ローカルLLM）、`priority_flag`（MUST_WATCH / NORMAL）、`relevance_score`（1〜5）、3 行要約、業務への示唆（`impact`）を付けます。スコア 4 以上のうち MUST_WATCH を最大 6 本まで優先して確保し、残り枠をそれ以外のスコア上位で埋めて 1 日最大 9 本を掲載します（一般記事が足りない日は重点ウォッチで埋めます）。MUST_WATCH は記事の主題そのものが重点領域の場合に限り、キーワードが一致するだけの記事は対象外になるよう指示しています。同じ日に再実行した場合は残り枠の分だけ追加します。
- **持ち越し**: スコア 4 以上なのに枠に入らなかった記事は、評価結果ごと `data/backlog.json` に 3 日間残し、翌日以降の候補にします（Gemini は呼び直しません）。スコア不足の記事と持ち越し期限が切れた記事の URL は `data/seen.json` に 60 日間記録し、再評価しません。
- **混雑時**: Gemini が混雑（5xx）を返し続けたり、モデルが提供終了（404）だったりした場合は、API のモデル一覧から Flash 系の代替モデルを選んで切り替えます。
- **無料枠対策**: フィード評価は 10 件ずつまとめて 1 リクエストで処理し、リクエスト間隔も空けています。レート制限・日次クォータに達したら中断し、未処理分は翌日に持ち越します。無料枠の上限はモデル・時期によって変わるため、[AI Studio のレート制限](https://aistudio.google.com/usage) を確認し、必要に応じて `MAX_NEW_ITEMS` や `GEMINI_MODEL` を調整してください。
- **重複排除**: URL を正規化（utm パラメータ除去、arXiv はバージョン番号除去）して既存データと比較します。
- **デプロイ**: `GITHUB_TOKEN` による push は他のワークフローを起動しないため、各ワークフローが `deploy.yml` を直接呼び出してデプロイします。手動で `index.html` などを push した場合は `deploy.yml` が push トリガーで動きます。
- **同時実行**: Issue を連続で作成して push が競合した場合、最新の main を取得して結果だけ再適用します（Gemini は再実行しません）。
- **データ量**: `feeds.json` は新しい順に最大 1000 件（`MAX_FEED_ITEMS`）を保持します。
- **既読状態**: ブラウザの `localStorage` に保存するため、端末ごとに独立です。
- **schedule の注意**: GitHub の cron は混雑時に遅れることがあります。また 60 日間リポジトリに動きが無いと schedule が自動停止しますが、毎日のコミットで通常は継続します。

## カスタマイズ

- **取得元の追加・変更**: `scripts/fetch_feeds.py` の `SOURCES` に `{"name": ..., "kind": "rss", "url": ...}` を追加
- **推奨タグ / プロンプト**: `scripts/common.py` の `PREFERRED_TAGS` と `SYSTEM_INSTRUCTION`
- **見た目**: `assets/style.css` の `:root` 変数（ソースごとのバッジ色は `.badge.src-<name>`）
