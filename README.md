# masutaka-feed

[![Test](https://github.com/masutaka/masutaka-feed/actions/workflows/test.yml/badge.svg?branch=main)][Test]
[![Deploy - GitHub Actions](https://github.com/masutaka/masutaka-feed/actions/workflows/deploy.yml/badge.svg?branch=main)][Deploy]

[Test]: https://github.com/masutaka/masutaka-feed/actions/workflows/test.yml?query=branch%3Amain
[Deploy]: https://github.com/masutaka/masutaka-feed/actions/workflows/deploy.yml?query=branch%3Amain

個人の GitHub のアクティビティと、はてなブックマークのお気に入りを Mastodon に投稿するサーバーレスアプリケーション。前日に投稿したものは、AI の総括とともにメールでも届ける。

## github/

```mermaid
graph TD
    subgraph "データソース"
        A[/GitHub のプライベートフィード/]
        R[/GitHub README/]
    end

    subgraph "AWS"
        direction LR
        G[EventBridge Scheduler<br/>5分ごと] -->|1: 起動| H[Feed Subscriber Lambda]
        H -->|5: 新着があれば<br/>送信| Q[[SQS FIFO キュー]]
        H -.->|4: README とともに<br/>読み書き| I[(DynamoDB)]
        Q -->|6: 起動| D[Notifier Lambda]
        Q -.->|失敗が続いたら| X[[デッドレターキュー]]
        D -.->|7: README を読む| I
        D -.->|8: 紹介文を生成| B[Amazon Bedrock<br/>Claude Haiku]
    end

    E[Mastodon]
    F[Pushover]

    A -.->|2: 取得| H
    R -.->|3: star, fork, public の<br/>イベントなら取得| H
    D -->|9: 絞り込んで投稿| E
    D -->|9: 絞り込んで投稿| F
```

> [!NOTE]
> 「9: 絞り込んで投稿」の条件は次のとおり。
>
> - Mastodon: `GH_TITLE_IGNORE_REGEXP` か `GH_URL_IGNORE_REGEXP` に一致するものを除いて投稿する
> - Pushover: Mastodon に投稿したもののうち、タイトルが `GH_TITLE_PUSHOVER_REGEXP` に一致するものだけを送る
>
> これとは別に、PR のマージとリリースのイベントは投稿しない。
>
> star, fork, public のイベントの投稿には、README から生成した日本語の紹介文を添える。README の取得や紹介文の生成に失敗したら、紹介なしで投稿する。Pushover に送る内容は変えない。
>
> README は、Subscriber が新着を SQS に送る前に取得して DynamoDB に記録し、Notifier はそれを読む。
>
> README は `README.md` のほか、`README.rst` などの名前や、`.github/` と `docs/` からも探す。候補と優先順は `github/subscriber/readme.ts` にある。

## hatebu/

```mermaid
graph TD
    subgraph "データソース"
        A[/はてブのお気に入りフィード/]
        W[/ブックマークされた記事/]
    end

    subgraph "AWS"
        direction LR
        G[EventBridge Scheduler<br/>15分ごと] -->|1: 起動| H[Feed Subscriber Lambda]
        H -->|5: 新着があれば<br/>送信| Q[[SQS FIFO キュー]]
        H -.->|4: 記事の本文とともに<br/>読み書き| I[(DynamoDB)]
        Q -->|6: 起動| D[Notifier Lambda]
        Q -.->|失敗が続いたら| X[[デッドレターキュー]]
        D -.->|8: 要約を生成| B[Amazon Bedrock<br/>Claude Haiku]
        D -.->|7: コメントがなければ<br/>記事の本文を読む| I
    end

    E[Mastodon]

    W -.->|3: 取得| H
    A -.->|2: 取得| H
    D -->|9: 投稿| E
```

> [!NOTE]
> コメントのないブックマークの投稿には、記事から生成した日本語の要約を添える。記事の取得や要約の生成に失敗したら、要約なしで投稿する。
>
> 記事は、コメントの有無によらず Subscriber が取得する。コメントのあるブックマークでは要約は作らず、ダイジェストの材料にする。

## digest/

```mermaid
graph TD
    subgraph "AWS"
        direction LR
        G[EventBridge Scheduler<br/>毎日 7:00 JST] -->|1: 起動| D[Digest Lambda]
        D -.->|3: 総括を生成| B[Amazon Bedrock<br/>Claude Haiku]
        D -.->|2: 前日の投稿と<br/>その本文を読む| I[(DynamoDB)]
        D -->|4: 送信| S[[SNS トピック]]
    end

    M[メール]

    S -->|5: 配信| M
```

> [!NOTE]
> 前日に Mastodon へ投稿したものを、総括と一覧にして1通のメールで送る。総括の材料には、Subscriber が取得した README や記事の本文を使う。総括の生成に失敗したら、一覧だけで送る。
>
> 投稿と本文を DynamoDB にどう記録するかは、[DynamoDB](#dynamodb) の節に書く。

## DynamoDB

GitHub（`github-state`）とはてブ（`hatebu-state`）のテーブルは、どちらも次の属性を持つ。ソートキーはない。

| 属性 | 型 | 内容 | Writer | Reader |
|---|---|---|---|---|
| `entry_id` | String | パーティションキー。フィードのエントリーの ID（GitHub は `<id>`、はてブは `rdf:about`） | Subscriber | - |
| `entry_data` | Map | フィードのエントリー | Subscriber | - |
| `source` | String | GitHub は star, fork, public のイベントのリポジトリの README、はてブは記事の本文 | Subscriber | Notifier, Digest |
| `processed_at` | Number | SQS に送った時刻（epoch 秒）。新着の判定に使う | Subscriber | Subscriber |
| `post` | Map | 投稿の時刻、タイトル、URL など。新着の判定にも使う | Notifier | Subscriber, Digest |
| `ttl` | Number | DynamoDB の TTL で項目を消す時刻（epoch 秒、30日後） | Subscriber | - |

## デプロイ

main にマージすると、GitHub Actions が `make deploy` で `app` スタックをデプロイする。

GitHub Actions のデプロイ用 IAM role と OIDC provider は、`bootstrap.yaml` の `bootstrap` スタックで管理する。GitHub Actions のデプロイでは更新しないため、変更したらローカルから管理者権限で `make deploy-bootstrap` を実行する。
