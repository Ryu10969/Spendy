# Spendy 技術設計書

## システム構成

ブラウザはReactの画面からREST APIを呼び出す。ControllerがHTTPリクエストを受け取り、Serviceが処理の順序とトランザクションを管理する。支出の配分、精算、集計のルールはHTTP処理から分離し、DBへの読み書きは主にSpring Data JPAのRepositoryを使う。APIのDTOと永続化モデルは分けている。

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

| 環境 | 配信とDB |
| --- | --- |
| ローカル開発 | ViteがAPIへのリクエストをSpring Bootに転送する。Docker ComposeでPostgreSQL 17を起動する。 |
| 提出用の公開デモ | ローカルで完成させたDockerイメージをGHCR（`ghcr.io/ryu10969/spendy`）に登録し、Render Freeでダイジェストを固定して配信する。Spring BootがReactの静的ファイルとAPIを同一オリジンで提供し、提出専用のNeon FreeのPostgreSQL 18.7に接続する。 |
| AWS向け構成 | CloudFrontを入口とし、静的ファイルはS3、APIはApplication Load Balancer経由でECS Fargateが配信する。DBはRDS for PostgreSQL 17。初期のイベント版を配備した構成で、現在の提出用デモの配信先はRenderである。 |

公開デモの配信に使った公開リポジトリのコミットは `ffbc60e83f880a5f3ede5f14b2aca4a17bd7ec0b`。2026年11月29日に、Renderの配信履歴とアプリ起動時のPostgreSQLバージョンを照合した。 [Dockerfile](../../Dockerfile) · [ローカルDBの構成](../../docker-compose.yml)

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

`project_members` はプロジェクト内のメンバーを表す。Serviceは、支払った人と負担する人が支出と同じプロジェクトに属することを確認する。支出の登録時には、負担者ごとの金額（`allocated_share`）と配分順（`allocation_order`）を `expense_participants` に保存する。負担者や配分順の重複は、支出単位の一意制約でも防ぐ。

`settlement_runs` には精算方式、対象範囲、計算条件のフィンガープリント（`source_state_fingerprint`）を保存する。メンバー別の残高と送金案は子テーブルに記録する。対象範囲はEventではプロジェクト全体（`PROJECT`）、Continuousでは指定した年月（`YEAR_MONTH`）である。対象範囲と方式ごとに有効な精算結果を1件に絞るため、`CURRENT` の行に一意インデックスを設けている。

外部キーで関連テーブル間の参照を維持し、CHECK制約で負担額などの値域を検証する。Flywayがスキーマの変更順と適用履歴を管理する。 [Flywayマイグレーション](../../backend/src/main/resources/db/migration/)

## REST API

`{publicToken}` はパス上でプロジェクトを特定するために使う。

| HTTP | パス | 用途 |
| --- | --- | --- |
| GET / POST | `/api/projects` | 一覧の取得・作成 |
| GET | `/api/projects/page` | 条件に合う一覧をページ単位で取得 |
| GET / DELETE | `/api/projects/{publicToken}` | 詳細の取得・論理削除 |
| POST | `/api/projects/{publicToken}/members` | メンバーの追加 |
| PATCH | `/api/projects/{publicToken}/members/{memberId}` | メンバーの名前を変更 |
| GET / POST | `/api/projects/{publicToken}/expenses` | 支出一覧の取得・登録 |
| PATCH / DELETE | `/api/projects/{publicToken}/expenses/{expenseId}` | 支出の編集・削除 |
| GET | `/api/projects/{publicToken}/settlements` | 精算結果の取得。利用中のプロジェクトでは、再利用できる結果がなければ計算して保存する |
| GET | `/api/projects/{publicToken}/analytics` | 継続プロジェクトの月次分析 |
| POST | `/api/projects/{publicToken}/archive` | イベントをアーカイブし、支出の登録・編集・削除を止める |
| GET | `/api/demo/home/monthly-overview` | 提出デモで、継続とイベントの月次支出を集計 |
| GET | `/api/demo/analytics` | 提出デモで、選んだ継続プロジェクトを指定期間で集計 |

精算APIはEventでは年月を取らず、Continuousでは `month=YYYY-MM` を受け取る。支出の編集時にリクエストの `version` と保存済みのバージョンが異なる場合は、`409 Conflict` を返す。 [プロジェクトのController](../../backend/src/main/java/com/splitmate/project/controller/ProjectController.java) · [支出のService](../../backend/src/main/java/com/splitmate/expense/service/ExpenseService.java)

## 配分と精算の計算

1. **支出登録時に負担額を決める。** 日本円を整数で扱い、割り切れない余りはメンバーの表示順で1円ずつ配る。合計1,000円を3人で均等に負担する場合は334円・333円・333円になる。配分結果を保存し、精算時は登録済みの負担額を使う。
2. **メンバーごとに精算前の残高を求める。** 支払額から負担額を引き、残高が負の人を送金側、正の人を受取側にする。
3. **送金側と受取側を組み合わせる。** `FEWER_TRANSFERS` は残りの債務額と債権額がそれぞれ大きい人から選ぶ貪欲法である。`UNDERSTANDABLE` は両側でメンバーの表示順を使う。各ステップでは両者の残額の小さい方を送金額とし、双方の残額を減らす。方式を変えても精算前の残高は共通である。数学的な最小送金回数の保証は、この貪欲法の目的に含まれない。
4. **丸めの結果を記録する。** 指定の丸め単位で求めた候補額と補正額を残す。最終的な送金案が整数円で計算した残高と一致することを確認する。

[配分の実装](../../backend/src/main/java/com/splitmate/expense/domain/EqualSplitAllocator.java) · [精算計算の実装](../../backend/src/main/java/com/splitmate/settlement/domain/SettlementCalculator.java)

## トランザクションと同時更新

支出を編集するときは、JPAの `@Version` を使って更新競合を検知する。画面を開いたあとに別の利用者が同じ支出を更新した場合、古いバージョンの更新を拒否する。

支出の変更と精算結果の生成は、どちらも最初に対象プロジェクトの行を `PESSIMISTIC_WRITE` でロックする。配分の置き換えと精算結果の失効は、支出変更と同じトランザクションで確定する。支払日を別の月に移した場合は、新旧両方の月を失効対象とする。このロック順により、支出更新の途中で精算条件を読み取る競合を避ける。

精算結果を取得するときは、支出・支払った人・保存済みの配分・丸め単位などからフィンガープリントを計算する。Continuousでは対象年月も計算条件に含む。同じ対象範囲・同じ方式の有効な結果でフィンガープリントが一致すれば再利用する。新しい結果が必要な場合は、採番から残高・送金案の保存までを一つのトランザクションで行う。 [精算のService](../../backend/src/main/java/com/splitmate/settlement/service/SettlementService.java) · [フィンガープリントの実装](../../backend/src/main/java/com/splitmate/settlement/domain/SettlementFingerprint.java)

## アクセス制御と運用

提出用デモはログイン不要の公開モードで動く。プロジェクトは `publicToken` で特定し、利用者全員が同じ架空の台帳にアクセスする。第三者によるデータの閲覧・変更・削除や、運用上のリセットがあり得るため、個人情報や実際の支出は入力しない。

書き込みでは設定済みの `Origin` とカスタムヘッダーを検証し、リクエストに本文がある場合はJSONを要求する。精算のGETは結果を保存する場合があるため、カスタムヘッダーと同一オリジンの確認を行う。これらは、別サイトからブラウザを通じた意図しないリクエストを抑えるための検証である。利用者ごとの本人確認やアクセス権の判定には使わない。

起動時に提出専用DBの接続先・DB名・識別子を照合する。DB接続ではTLSで証明書とホスト名を確認し、初期化ロールと通常の実行ロールを分けている。運用時は必要に応じてHTTP Basic認証モードに切り戻せる。 [デモのアクセス制御](../../backend/src/main/java/com/splitmate/demo/DemoAccess.java) · [提出DBの設定と検証](../../backend/src/main/java/com/splitmate/demo/DemoDatabase.java)

## 設計判断の記録

ADR-0003とADR-0006で、Event全体とContinuous月次の精算方法、計算条件の識別、プロジェクト行を先にロックする順序を定めた。ADR-0008とADR-0009では、利用者単位の匿名アクセスとホーム集計の製品向け契約を定めた。製品版の利用者ごとの認証・認可は、設計と一部の基盤実装まで進んでおり、本番への導入と受け入れ検証が残っている。

## テスト

| テスト | 確認すること |
| --- | --- |
| 単体テスト | 配分・精算の整数計算、送金順、丸め、計算条件の違いを検証する。 |
| APIテスト | 入力検証、レスポンスの契約、更新競合時のエラー応答を検証する。 |
| PostgreSQL統合テスト | マイグレーション、DB制約、支出の永続化、支出更新と精算の行ロックを検証する。 |
| ブラウザ・集計の検証 | PC幅・スマートフォン幅で画面を操作し、Home・プロジェクト詳細・支出分析の値をAPI応答と支出明細からの独立集計に照合する。 |

PostgreSQLが必要なテストには、使い捨てのテストDBを用意して接続先を設定し、`SPLITMATE_POSTGRES_INTEGRATION_TEST=true` を指定する。通常の `./gradlew test` ではこの設定を要求する統合テストはスキップされる。件数と検証対象のコミットはREADMEの「テストと品質管理」に記載している。 [精算計算のテスト](../../backend/src/test/java/com/splitmate/settlement/domain/SettlementCalculatorTests.java) · [行ロックの統合テスト](../../backend/src/test/java/com/splitmate/settlement/ProjectLockIntegrationTests.java)
