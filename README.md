# ipad-pdf-pages

iPadだけでPDFのページ編集ができる、最小機能のWebアプリ（PWA）です。処理はすべてiPad内で行い、PDFをサーバーへ送ることはありません。

できること：

- PDFを開く／画像（JPG・PNG）からPDFを作る
- ページの並び替え（長押しドラッグ）・削除・追加（空白／画像／別のPDF）・回転・複製
- 削除直後の「元に戻す」
- 作業中の1件だけ自動保存（閉じても続きから再開）
- 共有ボタン1つで書き出し（元のファイルは上書きしません）

## GitHub Pagesで公開する

1. このリポジトリをGitHubへpushする
2. リポジトリの **Settings → Pages** を開く
3. **Build and deployment** の Source で **Deploy from a branch** を選び、Branch は `main` ／ フォルダは `/ (root)` を選んで **Save**
4. 表示されたURL（`https://sutbun.github.io/ipad-pdf-pages/`）をiPadのSafariで開く

## iPadのホーム画面に追加する

1. Safariで上のURLを開く
2. 共有ボタン → **ホーム画面に追加**
3. 次回からはホーム画面の「PDFページ」アイコンから、普通のアプリのように全画面で起動できます（初回読み込み後はオフラインでも動きます）
