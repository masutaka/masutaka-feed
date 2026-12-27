# AGENTS.md

## 作業の完了条件

コードを変えたら、`make lint` と `make test` が通ることを確かめる。Claude Code では、未コミットの変更があれば Stop hook（`.claude/hooks/on-stop.sh`）が両方を実行する。

`template.yaml` を変えたら、`make validate` も通ることを確かめる。Stop hook は `make validate` を実行しない。

## プロジェクト概要

AWS SAMを使用したサーバーレスアプリケーション。構成図は @README.md 参照。リソースの定義は `template.yaml` にある。

個人の興味や素振りのために作っている。実用上の必要性が高くない機能も作る。この前提は issue や PR に毎回書かない。

### SQSキュー

MessageGroupIdをキューごとに固定して全体の順序を保つため、失敗したメッセージがDLQに移るまで後続のメッセージは処理されない。順序を守るための仕様として受け入れている。

### DynamoDBテーブル

属性ごとに、どの Lambda が書き、どれが読むかは、README.md の「DynamoDB」の節に書いている。

- Subscriber は、本文（`source` 属性）を SQS に送る前に書く。送った後だと、書く前に Notifier が動いて本文を読めないことがあるため。Notifier は `ConsistentRead` で読む
- 新着かどうかは、項目があるかではなく、`processed_at` と `post` のどちらもないかで判定する。項目を書いた後に送信が失敗したエントリーを、二度と送らなくならないようにするため
  - `post` も見るのは、送信の後に `processed_at` を書けなくても、Notifier が投稿済みなら送り直さないため。5分を過ぎて送り直すと、FIFO の重複排除でも弾かれず、二重に投稿される
- Subscriber と Notifier は `UpdateItem` で同じ項目に書く。Subscriber は SQS に送ってからも書くため、`PutItem` にすると先に動いた Notifier の `post` 属性を消してしまう

### 本文の取得

- README と記事の本文は、フィードのエントリーに紐づくため Subscriber が取得する
- Subscriber の Timeout は5分より短くする。GitHub の Subscriber は5分おきに動き、実行が重なると同じ新着を2回送りうる。FIFO の重複排除の期間は5分間のため、二重に投稿されることがある
- README を GitHub REST API で取得しないのは、認証なしでは IP アドレスごとの回数制限に、ほかの利用者の分でかかるおそれがあり、認証するとトークンの管理が増えるため。`No README found` のログが多ければ見直す
- README が symlink のときは、`raw.githubusercontent.com` がリンク先のパスだけを返し、そのパスが紹介文と総括の材料になる。これは受け入れる
- GitHub の絞り込み（`GH_TITLE_IGNORE_REGEXP` など）は Notifier で行う。投稿しないイベントでも README を取得することは受け入れる

### CloudWatchアラーム

外部フィードの一時的な5xxなど、次回実行で自然復旧する単発の失敗は通知しない。Subscriber関数は数回続けて失敗したときだけ、Digest関数は Lambda の非同期の再試行（2回）まで含めて3回とも失敗したときだけ通知する。

Notifier関数のエラーは監視しない。一時的な失敗はSQSの再試行で復旧し、失敗し続けたメッセージはDLQに移ってDLQのアラームで通知されるため。

DLQのアラームは、DLQにメッセージが残っている間はALARMのままなので、次にDLQに移ったメッセージは通知されない。通知を受けたら、DLQのメッセージを元のキューに戻すか削除して、DLQを空にする。元のキューに戻したメッセージはキューの末尾に入るため、投稿は古い順にならない。

### Bedrock を使う機能

紹介文（`github/notifier/introduction.ts`）・要約（`hatebu/notifier/summary.ts`）・ダイジェストの総括（`digest/overview.ts`）に共通の前提。

- 材料の README や記事は第三者が書けるため、プロンプトインジェクションを前提にする。紹介文と要約では、出力の検証で防げるのはリンク・メンション・ハッシュタグなどの形式まで。材料に書かれた指示にモデルが従えば、誤解を招く文が投稿されることはありうる。ダイジェストの検証は、日次ダイジェストの節に書く
- モデルは `global.anthropic.claude-haiku-4-5-20251001-v1:0`（Global cross-Region inference）。Claude Haiku 5.5 はこのアカウントでは使えない。精度を求めるものではなく、費用も小さいため、Haiku 4.5 で足りるとしている。`template.yaml` の `Mappings` で定義し、IAM では必要な3つの ARN だけを許可する
- 外部の呼び出しにはすべてタイムアウトを設け、Lambda の Timeout に収める。Lambda 全体がタイムアウトすると、紹介文・要約・総括なしで投稿・送信するフォールバックが働かないため
- 紹介文・要約・総括を作れない状態（Bedrock の失敗など）が続いても、自動では通知しない。それらなしで投稿・送信されるだけのため。最初の紹介文・要約付きの投稿は、デプロイ後にログで確かめる

### リポジトリの紹介文（star, fork, public のイベント）

- GitHub の表示では見えない指示を手軽に仕込めないよう、Subscriber で README の HTML コメントを取り除いてから記録する。ただし、表示されない書き方はほかにもある

### 記事の要約（コメントのないはてブ）

- 材料は記事の本文。フィードの `content:encoded` の抜粋は使わない。100字ほどで、書き手の自己紹介で終わることが多く、要約の材料にならないため
- 記事の URL も第三者が選べるため、私的 IP などに向く URL は取得しない（SSRF 対策）

### 日次ダイジェスト

- 対象は、前日の 0:00〜24:00（JST）に Notifier が投稿したもの。Notifier の絞り込みをダイジェストで繰り返さずに済み、DLQ に移って投稿されなかったものも入らない
- 総括の材料は、Subscriber が取得した README や記事の本文（`source` 属性）。ダイジェストでは URL の中身を取りに行かない。取得や SSRF 対策が Subscriber と重複するため
  - はてブの Subscriber は、要約を付けないコメントのあるブックマークでも、記事を取得して記録する
  - 本文のないエントリー（star・fork・public 以外のイベント、取得に失敗したものなど）は、タイトルとコメントだけで総括に含める
- 自分のシステムから届くメールは信じやすいため、総括に URL らしき文字列があれば捨てる。送り先は自分のメールだけなので、メンションやハッシュタグなど Mastodon の投稿のような検証はしない。すべての URL を防げるわけではない
- 総括は1日分をまとめて1回の呼び出しで作る。作れなければ、一覧だけで送る
  - 件数が多い日もモデルの入力の上限に収まるよう、本文の合計に上限を設け、1件あたりの本文を短くする
  - 1回の大きな入力のため、Global cross-Region inference の TPM（tokens per minute）のクォータが足りないと、総括を作れない。両 Notifier の利用分も同じクォータを使う
- 1件もない日も「0件」として送る。メールが届くことで、ダイジェストが動いていると分かる
- Notifier が `post` 属性を書けなくても、投稿は止めない。SQS の再試行で二重に投稿されるため。そのエントリーはダイジェストに載らない
  - `post` 属性を書けない状態が続いても、自動では検知しない。ダイジェストでは、投稿がなかった日の0件と区別できない
- 送れなかった日は、Lambda を手動で実行し、イベント `{"date": "YYYY-MM-DD"}` で対象日を指定して送り直す。今日以降と、TTL（30日）より前の日付はエラーにする。途中までの分や、消えて欠けた分を、その日のダイジェストとして送らないため
- digest トピックは、メールを振り分けやすくするため lambda-alarms と分けている。メール購読はデプロイ後に AWS コンソールで設定し、確認メールを承認する

### Bedrock の停止

GitHub Actions variable の `BEDROCK_ENABLED` は通常 `true` にしておく。Bedrock を止めたいとき（料金が予想外に上がったときなど）は `false` にして、Deploy ワークフローを手動で実行する。両方の Notifier が Bedrock を呼ばずに、紹介文・要約なしで投稿する。ダイジェストも総括なしの一覧だけで送る。Subscriber は README や記事を取得し続ける。

- 変数を変えただけでは反映されない。デプロイで Lambda の環境変数に渡すため
- 未設定や、`true` と `false` 以外の値は、デプロイでエラーになる

### 予算アラーム

`MonthlyCostBudget` は、アカウント全体の月の費用が $10 を超えたとき（実績と予測）に lambda-alarms SNS トピックへ通知する。専用の AWS アカウントのため、アカウント全体を対象にしている。

lambda-alarms のトピックポリシー（`LambdaAlarmTopicPolicy`）はデフォルトのポリシーを置き換えるため、CloudWatch アラームと Budgets の両方に publish を許可している。片方を消すと、その通知が届かなくなる。

## 主要コマンド

ターゲットは `Makefile` にある。`make test` は digest・github/notifier・hatebu/notifier のテスト（node:test）を動かす。`make deploy` の前に `make build` が要る。

ローカル環境には SAM CLI をインストールしていない。SAM を使うターゲットは、次のように `SAM` 変数で uvx 経由に切り替える。

```bash
make validate SAM="uvx --from aws-sam-cli sam"
```

`uvx sam` は使わないこと。PyPI の `sam` は SAM CLI とは無関係のパッケージ（時系列の異常検知）で、SAM CLI のパッケージ名は `aws-sam-cli` のため。

### bootstrapスタック

`bootstrap.yaml` は、GitHub Actionsのデプロイ用IAMロール（`github-actions`）とOIDCプロバイダーを定義する。

- デプロイ用ロールは、そのロール自身ではデプロイできないため、`template.yaml` とは別スタック（`bootstrap`）にしている
- GitHub Actionsのデプロイでは更新しない。変更したら、管理者権限で `make deploy-bootstrap` を実行する
- ただしロールは `AdministratorAccess` を持つため、ロールが自分の権限を書き換えること自体は防げない
