# Spendy 技術設計書

## システム構成

ブラウザに表示するReactの画面から、REST APIを呼び出す。ControllerがHTTPリクエストを受け取り、Serviceが処理の順序とトランザクションを管理する。支出の配分、精算、集計の処理は、HTTPの処理から分離している。データベースの読み書きには主にSpring Data JPAのRepositoryを使い、APIの入出力を定義するDTOと永続化モデルは分けている。

```mermaid
flowchart LR
    U["ブラウザ"] --> F["React + TypeScript"]
    F -->|"REST / JSON"| C["Spring MVC Controller"]
    C --> S["Service<br/>処理の調整<br/>トランザクション管理"]
    S --> D["Domain<br/>支出の配分・精算・分析"]
    S --> R["Spring Data JPA"]
    R --> P["PostgreSQL"]
    M["Flyway"] -->|"スキーマのバージョン管理"| P
```

| 環境 | 配信方法とデータベース |
| --- | --- |
| ローカル開発 | ViteがAPIリクエストをSpring Bootに転送する。Docker ComposeでPostgreSQL 17を起動する。 |
| 提出用の公開デモ | ローカルでビルドしたDockerイメージをGHCR（`ghcr.io/ryu10969/spendy`）に登録する。Render Freeではイメージをダイジェストで指定する。Spring BootはReactの静的ファイルとAPIを同一オリジンで提供し、提出デモ専用のデータベース（Neon Free、PostgreSQL 18.7）に接続する。 |
| AWS向け構成 | CloudFrontを入口とし、静的ファイルはS3から、APIはApplication Load Balancerを経由してECS Fargateから配信する。データベースにはRDS for PostgreSQL 17を使用する。これは初期のイベント版を配備したときの構成であり、現在の提出用デモはRenderで配信している。 |

公開デモの配信に用いた公開リポジトリのコミットは `ffbc60e83f880a5f3ede5f14b2aca4a17bd7ec0b` である。2026年11月29日に、Renderの配信履歴と、起動ログに記録されたPostgreSQLのバージョンを確認した。 [Dockerfile](../../Dockerfile) · [ローカルDBの構成](../../docker-compose.yml)

## データモデル

次のER図は、支出を記録してから精算結果を保存するまでに使う主なテーブルの関係を示す。

```mermaid
erDiagram
    projects ||--o{ expenses : "支出を持つ"
    project_members ||--o{ settlement_transfers : "送金する"
    project_members ||--o{ settlement_balances : "残高を持つ"
    project_members ||--o{ expense_participants : "負担する"
    expenses ||--o{ expense_participants : "負担を配分する"
    projects ||--o{ project_members : "メンバーを持つ"
    settlement_runs ||--o{ settlement_transfers : "送金案を保存する"
    project_members ||--o{ settlement_transfers : "受け取る"
    settlement_runs ||--o{ settlement_balances : "残高を保存する"
    project_members ||--o{ expenses : "支払う"
    projects ||--o{ settlement_runs : "精算結果を持つ"
```

`project_members` は、プロジェクトごとのメンバーを表す。Serviceは、支払者と負担者が、その支出を記録したプロジェクトに所属していることを確認する。登録時には、各負担者の負担額（`allocated_share`）と配分順（`allocation_order`）を `expense_participants` に保存する。支出ごとに一意制約を設け、負担者や配分順の重複を防ぐ。

`settlement_runs` には、精算方式、対象範囲、計算条件のフィンガープリント（`source_state_fingerprint`）を保存する。メンバーごとの残高と送金案は、関連する子テーブルに保存する。イベントプロジェクト（Event）は全期間（`PROJECT`）、継続プロジェクト（Continuous）は指定した年月（`YEAR_MONTH`）を精算の対象とする。各プロジェクトでは、対象範囲と精算方式の組み合わせごとに、有効な精算結果を最大1件に制限する。`CURRENT` の行に一意インデックスを設け、この条件を守る。

外部キーでテーブル間の参照整合性を保つ。負担額などが許容範囲を外れたデータは、CHECK制約で拒否する。Flywayでスキーマ変更の適用順序と履歴を管理する。 [Flywayマイグレーション](../../backend/src/main/resources/db/migration/)

## REST API

パスパラメーターの `{publicToken}` は、対象のプロジェクトを特定するために使う。

| HTTP | パス | 用途 |
| --- | --- | --- |
| GET / POST | `/api/projects` | プロジェクト一覧の取得・プロジェクトの作成 |
| GET | `/api/projects/page` | 条件に合うプロジェクトをページ単位で取得 |
| GET / DELETE | `/api/projects/{publicToken}` | 詳細の取得・論理削除 |
| POST | `/api/projects/{publicToken}/members` | メンバーの追加 |
| PATCH | `/api/projects/{publicToken}/members/{memberId}` | メンバーの名前を変更 |
| GET / POST | `/api/projects/{publicToken}/expenses` | 支出一覧の取得・登録 |
| PATCH / DELETE | `/api/projects/{publicToken}/expenses/{expenseId}` | 支出の編集・削除 |
| GET | `/api/projects/{publicToken}/settlements` | 精算結果を取得する。利用中のプロジェクトで再利用できる結果がなければ、精算結果を計算して保存する。 |
| GET | `/api/projects/{publicToken}/analytics` | 継続プロジェクトの月次分析 |
| POST | `/api/projects/{publicToken}/archive` | イベントをアーカイブし、支出の登録・編集・削除を止める |
| GET | `/api/demo/home/monthly-overview` | 提出デモで、継続とイベントの月次支出を集計 |
| GET | `/api/demo/analytics` | 提出デモで、選択した継続プロジェクトの支出を指定期間で集計 |

精算APIは、イベントプロジェクトでは全期間を対象とし、年月を指定した場合はエラーを返す。継続プロジェクトの精算では `month=YYYY-MM` の指定が必須である。支出を編集するときに、リクエストの `version` が保存済みのバージョンと一致しない場合は、`409 Conflict` を返す。 [プロジェクトのController](../../backend/src/main/java/com/splitmate/project/controller/ProjectController.java) · [支出のService](../../backend/src/main/java/com/splitmate/expense/service/ExpenseService.java)

## 配分と精算の計算

1. **支出の登録時に負担額を決める。** 金額は整数円で扱い、均等割りで余りが出たときは、メンバーの表示順に1円ずつ配る。合計1,000円を3人で均等に負担する場合、各メンバーの負担額は334円・333円・333円となる。配分結果を保存し、精算には保存済みの負担額を使う。
2. **メンバーごとに精算前の残高を求める。** 各メンバーの支払額から負担額を引く。残高が負のメンバーを送金側、正のメンバーを受取側とする。
3. **送金側と受取側を組み合わせる。** `FEWER_TRANSFERS` は、送金側で残りの債務額が最も大きいメンバーと、受取側で残りの債権額が最も大きいメンバーを組み合わせる貪欲法である。`UNDERSTANDABLE` は、どちらの側もメンバーの表示順に組み合わせる。各ステップの送金額は、送金側の残りの債務額と受取側の残りの債権額のうち、小さい方とする。送金額を双方の残額から差し引く。どちらの方式でも精算前の残高は同じである。残高の組み合わせによっては、貪欲法で求めた送金案よりも少ない回数で精算できる。
4. **丸めの結果を記録する。** 指定された丸め単位で求めた候補額と補正額を保存する。最終的な送金案が、整数円で求めた精算前の残高と整合することを確認する。

[配分の実装](../../backend/src/main/java/com/splitmate/expense/domain/EqualSplitAllocator.java) · [精算計算の実装](../../backend/src/main/java/com/splitmate/settlement/domain/SettlementCalculator.java)

## トランザクションと同時更新

支出の編集時は、JPAの `@Version` を使って更新の競合を検知する。画面を開いたあとで別の利用者が同じ支出を更新した場合、古いバージョンのデータに対する更新要求を拒否する。

支出の変更と精算結果の生成では、どちらも対象プロジェクトの行を最初に `PESSIMISTIC_WRITE` でロックする。配分の置き換えや精算結果の失効が必要なときは、支出の変更と同じトランザクションで確定する。継続プロジェクトで支払日を別の月に変更した場合は、変更前と変更後の両月の精算結果を失効させる。この順序でロックを取ることで、支出の更新と精算の生成が重なり、更新前の条件で計算した結果が有効なまま残ることを防ぐ。

精算結果を取得するときは、支出情報・支払者・保存済みの配分情報・丸め単位などからフィンガープリントを計算する。継続プロジェクトでは、対象年月も計算条件に含める。対象範囲と精算方式が同じ有効な結果のうち、フィンガープリントが一致するものを再利用する。新たに精算結果を生成する場合は、採番から残高と送金案の保存までを一つのトランザクションで行う。 [精算のService](../../backend/src/main/java/com/splitmate/settlement/service/SettlementService.java) · [フィンガープリントの実装](../../backend/src/main/java/com/splitmate/settlement/domain/SettlementFingerprint.java)

## アクセス制御と運用

提出用デモは、ログイン不要の公開モードで運用する。`publicToken` はプロジェクトの特定に使い、利用者全員が同じ架空の台帳にアクセスする。ほかの利用者もデータを閲覧・変更・削除でき、運用上の都合で台帳をリセットする場合がある。個人情報や実際の支出は入力しない。

書き込み時は、リクエストの `Origin` が設定値と一致することを確認し、カスタムヘッダーを検証する。本文がある場合はJSON形式を要求する。精算APIへのGETリクエストでは結果を保存することがあるため、カスタムヘッダーを検証し、同一オリジンからのリクエストであることを確認する。いずれも、ブラウザが別サイトから意図せずリクエストを送るのを防ぐための検証であり、利用者の認証や認可には使わない。

起動時は、提出デモ専用のデータベースについて、接続先・データベース名・識別子を照合する。接続時にはTLSで証明書とホスト名を検証し、初期化用と通常の実行用でデータベースのロールを分けている。運用時には、必要に応じてHTTP Basic認証モードに切り戻せる。 [デモのアクセス制御](../../backend/src/main/java/com/splitmate/demo/DemoAccess.java) · [提出DBの設定と検証](../../backend/src/main/java/com/splitmate/demo/DemoDatabase.java)

## 設計判断の記録

ADR-0003とADR-0006では、イベントプロジェクトの全期間と継続プロジェクトの各月を対象とする精算方法、計算条件を識別する方法、プロジェクト行を先にロックする順序を定めた。ADR-0008とADR-0009では、利用者単位の匿名アクセスとホームでの集計について、製品版の仕様を定めた。製品版の認証・認可は設計を終え、基盤の一部を実装している。本番環境への導入と受け入れ検証が今後の課題である。

## テスト

| テスト | 確認すること |
| --- | --- |
| 単体テスト | 配分や精算の整数計算、送金順、丸めの処理、計算条件の識別を検証する。 |
| APIテスト | 入力検証、APIレスポンスの契約、更新が競合したときのエラーレスポンスを検証する。 |
| PostgreSQL統合テスト | マイグレーション、データベースの制約、支出の永続化、支出の更新と精算に使う行ロックを検証する。 |
| ブラウザ・集計の検証 | PCとスマートフォンの画面幅で動作を確認する。ホーム、プロジェクト詳細、支出分析の集計結果を、APIレスポンスおよび支出明細から独立に求めた集計値と照合する。 |

PostgreSQLを使うテストを実行するには、使い捨てのテスト用データベースを用意し、接続先と `SPLITMATE_POSTGRES_INTEGRATION_TEST=true` を設定する。この設定を省いて `./gradlew test` を実行すると、PostgreSQLへの接続が必要な統合テストはスキップされる。実行したテストの件数と対象コミットは、READMEの「テストと品質管理」に記載した。 [精算計算のテスト](../../backend/src/test/java/com/splitmate/settlement/domain/SettlementCalculatorTests.java) · [行ロックの統合テスト](../../backend/src/test/java/com/splitmate/settlement/ProjectLockIntegrationTests.java)
