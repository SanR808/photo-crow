// Shared by the worker, popup, batch page and isolated content script.
// Chrome's manifest language is independent of the paired desktop language.
(() => {
  const locales = ['ru', 'en', 'ja', 'zh-CN', 'ko']
  const strings = {
    appTitle: ["Photo Crow Inbox", "Photo Crow Inbox", "Photo Crow 受信箱", "Photo Crow 收件箱", "Photo Crow 받은함"],
    menuTitle: [
      "Сохранить в Photo Crow Inbox",
      "Save to Photo Crow Inbox",
      "Photo Crow の受信箱に保存",
      "保存到 Photo Crow 收件箱",
      "Photo Crow 받은함에 저장"
    ],
    confirmVault: ["Подтвердите библиотеку", "Confirm the library", "ライブラリを確認してください", "请确认素材库", "라이브러리를 확인하세요"],
    linkRequired: [
      "Нужна прямая ссылка HTTP или HTTPS",
      "Enter a direct HTTP or HTTPS link",
      "HTTP または HTTPS の直リンクを入力してください",
      "请输入 HTTP 或 HTTPS 直链",
      "HTTP 또는 HTTPS 직접 링크를 입력하세요"
    ],
    saved: ["Сохранено", "Saved", "保存しました", "已保存", "저장됨"],
    queued: ["В очереди", "Queued", "待機中", "已加入队列", "대기 중"],
    checkStatus: [
      "Проверьте состояние в Photo Crow",
      "Check the status in Photo Crow",
      "Photo Crow で状態を確認してください",
      "请在 Photo Crow 中查看状态",
      "Photo Crow에서 상태를 확인하세요"
    ],
    batchOpen: ["Выбрать изображения со страницы", "Choose images on this page", "このページの画像を選択", "选择此页面上的图片", "이 페이지의 이미지 선택"],
    batchTitle: ["Изображения со страницы", "Page images", "ページ内の画像", "页面图片", "페이지 이미지"],
    batchThreshold: ["Длинная сторона от", "Minimum long side", "長辺の最小値", "长边最小值", "긴 변의 최소 길이"],
    batchPixels: ["пикс.", "px", "px", "像素", "픽셀"],
    batchMinimum: ["Целое число от 400", "Whole numbers from 400", "400 以上の整数", "不小于 400 的整数", "400 이상의 정수"],
    batchSelectAll: ["Выбрать все видимые", "Select all visible images", "表示中の画像をすべて選択", "全选当前显示的图片", "표시된 이미지 모두 선택"],
    batchFile: ["Файл", "File", "ファイル", "文件", "파일"],
    batchSize: ["Разрешение", "Resolution", "解像度", "分辨率", "해상도"],
    batchVersion: ["Версия и формат", "Version and format", "バージョンと形式", "版本和格式", "버전 및 형식"],
    batchResult: ["Результат", "Result", "結果", "结果", "결과"],
    batchSrc: ["Из src", "From src", "src 属性", "来自 src 属性", "src 속성"],
    batchCurrent: ["Выбор браузера", "Browser choice", "ブラウザが選択", "浏览器选择", "브라우저 선택"],
    siteOriginal: ["Оригинал", "Original", "オリジナル", "原图", "원본"],
    siteLarge: ["Крупная версия", "Large image", "大きい画像", "大图", "큰 이미지"],
    sitePage: ["Со страницы", "Page image", "ページ上の画像", "页面上的图片", "페이지에 표시된 이미지"],
    sitePageInfo: ["Со страницы + данные", "Page image + details", "ページ上の画像と詳細", "页面上的图片及详情", "페이지 이미지 및 세부 정보"],
    siteRetry: [
      "Не удалось загрузить выбранную версию. Выберите «Со страницы» и повторите загрузку.",
      "Download failed for this version. Choose “Page image” and retry.",
      "このバージョンをダウンロードできませんでした。「ページ上の画像」を選んで再試行してください。",
      "无法下载此版本。请选择“页面上的图片”后重试。",
      "이 버전을 다운로드하지 못했습니다. ‘페이지에 표시된 이미지’를 선택하고 다시 시도하세요."
    ],
    siteDenied: [
      "Не удалось загрузить файл. Сайт может требовать входа. Если у вас есть доступ, сохраните файл в браузере и импортируйте его вручную.",
      "Download failed. The site may require sign-in. If you have access, save the file in your browser and import it manually.",
      "ダウンロードできませんでした。ログインが必要な場合があります。アクセス権がある場合はブラウザで保存し、手動で読み込んでください。",
      "下载失败。网站可能需要登录。如果您有访问权限，请用浏览器保存文件后手动导入。",
      "다운로드하지 못했습니다. 로그인이 필요할 수 있습니다. 접근 권한이 있다면 브라우저에서 파일을 저장한 후 직접 가져오세요."
    ],
    siteVersion: ["Версия файла {}", "Version of {}", "{} のバージョン", "{} 的版本", "{} 버전"],
    siteHint: [
      "Размеры указаны для изображений на странице. Доступность выбранной версии проверяется при скачивании. Если оригинал недоступен, выберите «Со страницы» и повторите загрузку.",
      "Dimensions refer to the images on the page. Availability is checked at download time. If the original is unavailable, choose “Page image” and retry.",
      "サイズはページ上の画像のものです。取得できるかどうかはダウンロード時に確認します。オリジナルを取得できない場合は「ページ上の画像」を選んで再試行してください。",
      "尺寸为页面上图片的尺寸。下载时会检查所选版本是否可用。若无法获取原图，请选择“页面上的图片”后重试。",
      "크기는 페이지에 표시된 이미지 기준입니다. 다운로드할 때 해당 버전을 받을 수 있는지 확인합니다. 원본을 받을 수 없다면 ‘페이지에 표시된 이미지’를 선택하고 다시 시도하세요."
    ],
    batchFormatUnknown: ["Формат неизвестен", "Unknown format", "不明な形式", "未知格式", "알 수 없는 형식"],
    batchHint: [
      "Размеры взяты со страницы. Показана версия, загруженная браузером, и предполагаемый формат по адресу файла.",
      "Dimensions come from the page. Each row shows the version loaded by the browser and the format suggested by the URL.",
      "サイズはページから取得しています。各行にブラウザが読み込んだバージョンと URL から推定した形式を表示します。",
      "尺寸来自页面。每行显示浏览器加载的版本以及根据网址推测的格式。",
      "크기는 페이지에서 가져옵니다. 각 행에는 브라우저가 불러온 버전과 URL로 추정한 형식이 표시됩니다."
    ],
    batchFiltered: [
      "Для этого размера нет изображений. Уменьшите порог.",
      "No images match this size. Lower the threshold.",
      "該当する画像がありません。長辺の最小値を下げてください。",
      "没有符合尺寸要求的图片。请调低长边最小值。",
      "조건에 맞는 이미지가 없습니다. 긴 변의 최소 길이를 줄여 보세요."
    ],
    batchSelected: ["Выбрано {}", "Selected {}", "選択済み {}", "已选 {}", "선택 {}"],
    batchProgress: ["Обработано {}", "Processed {}", "処理済み {}", "已处理 {}", "처리 완료 {}"],
    batchSave: ["Сохранить выбранные", "Save selected", "選択した画像を保存", "保存所选图片", "선택한 이미지 저장"],
    batchSaveNew: ["Сохранить новые", "Save new images", "新しい画像を保存", "保存新图片", "새 이미지 저장"],
    batchRetry: ["Повторить сбои и отмены", "Retry failed and cancelled", "失敗・キャンセル分を再試行", "重试失败和已取消的项目", "실패하거나 취소한 항목 다시 시도"],
    batchStop: ["Отменить загрузку", "Cancel download", "ダウンロードをキャンセル", "取消下载", "다운로드 취소"],
    batchStopping: ["Отменяем…", "Cancelling…", "キャンセル中…", "正在取消…", "취소 중…"],
    batchSaving: ["Загрузка…", "Downloading…", "ダウンロード中…", "正在下载…", "다운로드 중…"],
    batchDuplicate: ["Дубль", "Duplicate", "重複", "重复", "중복"],
    batchError: ["Ошибка", "Error", "エラー", "错误", "오류"],
    batchCancelled: ["Отменено", "Cancelled", "キャンセル済み", "已取消", "취소됨"],
    BATCH_RESTRICTED: [
      "Ссылки могут содержать закрытые параметры. Если у вас есть доступ, сохраните файл в браузере и импортируйте его вручную.",
      "The links may contain private parameters. If you have access, save the file in your browser and import it manually.",
      "リンクに非公開のパラメーターが含まれている可能性があります。アクセス権がある場合はブラウザで保存し、手動で読み込んでください。",
      "链接可能含有私密参数。如果您有访问权限，请用浏览器保存文件后手动导入。",
      "링크에 비공개 매개변수가 포함되어 있을 수 있습니다. 접근 권한이 있다면 브라우저에서 파일을 저장한 후 직접 가져오세요."
    ],
    BATCH_EMPTY: [
      "Нет загруженных изображений с длинной стороной от 400 пикселей. Прокрутите страницу и попробуйте снова.",
      "No loaded images have a long side of at least 400 px. Scroll through the page and try again.",
      "読み込み済みの画像に長辺が 400 px 以上のものがありません。ページをスクロールして再試行してください。",
      "已加载的图片中没有长边达到 400 像素的图片。请滚动页面后重试。",
      "불러온 이미지 중 긴 변이 400픽셀 이상인 이미지가 없습니다. 페이지를 스크롤한 후 다시 시도하세요."
    ],
    BATCH_PAGE: [
      "Откройте страницу HTTP или HTTPS с изображениями. Если расширение обновилось, перезагрузите страницу.",
      "Open an HTTP or HTTPS page with images. Reload the page if the extension has been updated.",
      "画像のある HTTP または HTTPS ページを開いてください。拡張機能を更新した場合はページを再読み込みしてください。",
      "请打开含图片的 HTTP 或 HTTPS 页面。如果刚更新过扩展程序，请重新加载页面。",
      "이미지가 있는 HTTP 또는 HTTPS 페이지를 여세요. 확장 프로그램을 업데이트했다면 페이지를 새로고침하세요."
    ],
    BATCH_BUSY: [
      "Сначала завершите текущую загрузку или отмените её.",
      "Finish or cancel the current download first.",
      "現在のダウンロードが完了するまで待つか、キャンセルしてください。",
      "请先完成或取消当前下载。",
      "현재 다운로드가 끝날 때까지 기다리거나 취소하세요."
    ],
    BATCH_INTERRUPTED: [
      "Результат не подтверждён. Проверьте статус в окне расширения.",
      "The result is unconfirmed. Check the status in the extension popup.",
      "結果を確認できませんでした。拡張機能のポップアップで状態を確認してください。",
      "结果尚未确认。请在扩展程序弹窗中查看状态。",
      "결과를 확인하지 못했습니다. 확장 프로그램 팝업에서 상태를 확인하세요."
    ],
    BATCH_LIMIT: [
      "В список входят первые 100 разных изображений.",
      "The list includes the first 100 unique images.",
      "重複を除いた先頭の 100 枚を表示しています。",
      "仅显示去重后的前 100 张图片。",
      "중복을 제외하고 처음 100개 이미지만 표시합니다."
    ],
    batchReload: [
      "Обновите вкладку, чтобы продолжить.",
      "Reload this tab to continue.",
      "このタブを再読み込みしてください。",
      "请重新加载此标签页以继续。",
      "계속하려면 이 탭을 새로고침하세요."
    ],
    quickTitle: ["Сохранить в Photo Crow", "Save to Photo Crow", "Photo Crow に保存", "保存到 Photo Crow", "Photo Crow에 저장"],
    quickDrop: ["Перетащите в Photo Crow", "Drop into Photo Crow", "Photo Crow にドロップ", "拖放到 Photo Crow", "Photo Crow에 놓기"],
    inbox: ["Inbox", "Inbox", "受信箱", "收件箱", "받은함"],
    close: ["Закрыть", "Close", "閉じる", "关闭", "닫기"],
    checking: ["Проверяем подключение…", "Checking connection…", "接続を確認中…", "正在检查连接…", "연결 확인 중…"],
    fallback: [
      "Папка больше недоступна. Выбран Inbox.",
      "This folder is no longer available. Inbox selected.",
      "このフォルダーは使用できなくなったため、受信箱を選択しました。",
      "此文件夹已不可用，已改选收件箱。",
      "이 폴더를 더 이상 사용할 수 없어 받은함을 선택했습니다."
    ],
    refresh: ["Обновить", "Refresh", "更新", "刷新", "새로고침"],
    connected: ["Подключено", "Connected", "接続済み", "已连接", "연결됨"],
    offline: ["Нет связи", "Disconnected", "未接続", "已断开", "연결 끊김"],
    unpaired: ["Нет пары", "Not paired", "未ペアリング", "未配对", "페어링 안 됨"],
    connect: ["Подключите приложение", "Connect to Photo Crow", "Photo Crow に接続", "连接到 Photo Crow", "Photo Crow에 연결"],
    instructions: [
      "В Photo Crow откройте «Настройки → Клиппер / Расширение». Включите клиппер, нажмите «Получить код» и введите код здесь в течение двух минут.",
      "In Photo Crow, open Settings → Clipper / Extension. Enable the clipper, click “Get pairing code” and enter the code here within two minutes.",
      "Photo Crow で「設定」→「クリッパー／拡張機能」を開きます。クリッパーを有効にし、「ペア設定コードを取得」をクリックして、2 分以内にここにコードを入力してください。",
      "在 Photo Crow 中打开“设置”→“采集器与扩展”。启用采集器，点击“获取配对码”，然后在两分钟内在此输入配对码。",
      "Photo Crow에서 설정 → 클리퍼 / 확장 프로그램을 여세요. 클리퍼를 켜고 ‘페어링 코드 받기’를 클릭한 후 2분 이내에 여기에 코드를 입력하세요."
    ],
    code: ["Код из приложения", "Pairing code", "ペア設定コード", "配对码", "페어링 코드"],
    pair: ["Подключить", "Connect", "接続", "连接", "연결"],
    library: ["Библиотека", "Library", "ライブラリ", "素材库", "라이브러리"],
    link: ["Прямая ссылка на файл", "Direct file link", "ファイルの直リンク", "文件直链", "파일 직접 링크"],
    source: [
      "Сохранится и адрес страницы на сайте {}.",
      "The page URL on {} will also be saved.",
      "{} のページ URL も保存されます。",
      "同时保存 {} 上的页面网址。",
      "{}의 페이지 URL도 저장됩니다."
    ],
    details: ["Название, автор и тег", "Title, author and tag", "タイトル、作者、タグ", "标题、作者和标签", "제목, 작가 및 태그"],
    title: ["Название", "Title", "タイトル", "标题", "제목"],
    author: ["Автор", "Author", "作者", "作者", "작가"],
    folder: ["Папка", "Folder", "フォルダー", "文件夹", "폴더"],
    tag: ["Тег", "Tag", "タグ", "标签", "태그"],
    noTag: ["Без тега", "No tag", "タグなし", "无标签", "태그 없음"],
    pin: ["Закрепить", "Pin", "固定", "固定", "고정"],
    unpin: ["Открепить", "Unpin", "固定を解除", "取消固定", "고정 해제"],
    pinned: [
      "Папка закреплена для быстрого сохранения.",
      "Folder pinned for quick saving.",
      "すぐに保存できるようフォルダーを固定しました。",
      "已固定文件夹，方便快速保存。",
      "빠르게 저장할 수 있도록 폴더를 고정했습니다."
    ],
    unpinned: ["Папка откреплена.", "Folder unpinned.", "フォルダーの固定を解除しました。", "已取消固定文件夹。", "폴더 고정을 해제했습니다."],
    hint: [
      "Чтобы выбрать Inbox или одну из шести закреплённых и недавних папок, нажмите Alt + ПКМ на изображении или перетащите его на панель Photo Crow.",
      "Alt + right-click an image or drag it onto the Photo Crow panel to choose Inbox or up to six pinned and recent folders.",
      "Alt キーを押しながら画像を右クリックするか、Photo Crow パネルにドラッグすると、受信箱と、固定済み・最近使ったフォルダー（最大 6 件）から保存先を選べます。",
      "按住 Alt 右键点击图片，或将图片拖到 Photo Crow 面板，即可选择收件箱或最多六个已固定和最近使用的文件夹之一。",
      "Alt 키를 누른 채 이미지를 우클릭하거나 Photo Crow 패널로 끌어오세요. 받은함 또는 고정 및 최근 사용 폴더 최대 6개 중에서 저장 위치를 선택할 수 있습니다."
    ],
    saveInbox: ["Сохранить в Inbox", "Save to Inbox", "受信箱に保存", "保存到收件箱", "받은함에 저장"],
    saveFolder: ["Сохранить в папку", "Save to folder", "フォルダーに保存", "保存到文件夹", "폴더에 저장"],
    destination: ["Отправка в «{}»", "Sending to “{}”", "「{}」に送信中", "正在发送到“{}”", "‘{}’에 보내는 중"],
    check: ["Проверить результат", "Check result", "結果を確認", "查看结果", "결과 확인"],
    retry: ["Проверить и повторить", "Check and retry", "確認して再試行", "检查并重试", "확인 후 다시 시도"],
    expiredRetry: [
      "Сеанс изменился. Можно только проверить результат. Если файла нет, забудьте отправку и выберите изображение заново.",
      "The session changed. You can only check the result. If the file is missing, forget this submission and select the image again.",
      "セッションが変わったため、結果の確認のみ可能です。ファイルがない場合は送信記録を削除し、画像を選び直してください。",
      "会话已更改，目前只能查看结果。若文件不存在，请清除此记录后重新选择图片。",
      "세션이 변경되어 결과만 확인할 수 있습니다. 파일이 없다면 이 전송 기록을 지우고 이미지를 다시 선택하세요."
    ],
    clear: ["Забыть отправку", "Forget submission", "送信記録を削除", "清除发送记录", "전송 기록 지우기"],
    clearConfirm: [
      "Забыть отправку в расширении? Приложение может продолжить импорт.",
      "Forget this submission in the extension? Photo Crow may continue importing it.",
      "拡張機能からこの送信記録を削除しますか？ Photo Crow での読み込みは続く場合があります。",
      "要从扩展程序中清除此发送记录吗？Photo Crow 可能会继续导入。",
      "확장 프로그램에서 이 전송 기록을 지울까요? Photo Crow에서 가져오기가 계속될 수 있습니다."
    ],
    forget: ["Отключить расширение", "Disconnect extension", "拡張機能の接続を解除", "断开扩展程序连接", "확장 프로그램 연결 해제"],
    forgetConfirm: [
      "Удалить ключ и сведения об отправке из Chrome? Чтобы отозвать доступ, нажмите «Отозвать доступ» в Photo Crow.",
      "Remove the key and submission details from Chrome? To revoke access, click “Revoke access” in Photo Crow.",
      "Chrome からキーと送信情報を削除しますか？ アクセス権を取り消すには Photo Crow で「アクセス権を取り消す」をクリックしてください。",
      "要从 Chrome 中移除密钥和发送详情吗？如需撤销权限，请在 Photo Crow 中点击“撤销授权”。",
      "Chrome에서 키와 전송 정보를 삭제할까요? 접근 권한을 취소하려면 Photo Crow에서 ‘접근 권한 취소’를 클릭하세요."
    ],
    vaultReset: [
      "Библиотека изменилась. Проверьте библиотеку и выберите папку заново.",
      "The library changed. Check the library and choose the folder again.",
      "ライブラリが変わりました。ライブラリを確認し、フォルダーを選び直してください。",
      "素材库已更改。请确认素材库并重新选择文件夹。",
      "라이브러리가 변경되었습니다. 라이브러리를 확인하고 폴더를 다시 선택하세요."
    ],
    disconnected: [
      "Связь с расширением прервана. Нажмите «Обновить».",
      "Connection to the extension was lost. Click Refresh.",
      "拡張機能との接続が切れました。「更新」をクリックしてください。",
      "与扩展程序的连接已断开。请点击“刷新”。",
      "확장 프로그램과의 연결이 끊어졌습니다. 새로고침을 클릭하세요."
    ],
    imported: ["Сохранено.", "Saved.", "保存しました。", "已保存。", "저장했습니다."],
    source_added: [
      "Источник добавлен к существующей карточке.",
      "Source added to the existing item.",
      "既存の作品に出典を追加しました。",
      "已为现有作品添加来源。",
      "기존 작품에 출처를 추가했습니다."
    ],
    skipped: ["Файл пропущен.", "File skipped.", "ファイルをスキップしました。", "已跳过文件。", "파일을 건너뛰었습니다."],
    opened: ["Выбрана существующая карточка.", "Existing item selected.", "既存の作品を選択しました。", "已选中现有作品。", "기존 작품을 선택했습니다."],
    cancelled: ["Сохранение отменено.", "Save cancelled.", "保存をキャンセルしました。", "已取消保存。", "저장을 취소했습니다."],
    failed: [
      "Сохранить не удалось. Проверьте файл в Photo Crow.",
      "Save failed. Check the file in Photo Crow.",
      "保存できませんでした。Photo Crow でファイルを確認してください。",
      "保存失败。请在 Photo Crow 中检查文件。",
      "저장하지 못했습니다. Photo Crow에서 파일을 확인하세요."
    ],
    attention: [
      "Нужен ваш выбор в Photo Crow. Затем проверьте результат.",
      "Choose what to do in Photo Crow, then check the result.",
      "Photo Crow で処理方法を選び、結果を確認してください。",
      "请在 Photo Crow 中选择处理方式，然后查看结果。",
      "Photo Crow에서 처리 방법을 선택한 후 결과를 확인하세요."
    ],
    pending: [
      "В очереди. Проверьте результат в расширении.",
      "Queued. Check the result in the extension.",
      "待機中です。拡張機能で結果を確認してください。",
      "已加入队列。请在扩展程序中查看结果。",
      "대기 중입니다. 확장 프로그램에서 결과를 확인하세요."
    ],
    unknown: [
      "Приложение не нашло эту отправку. Можно повторить её с тем же номером.",
      "Photo Crow could not find this submission. You can retry it with the same ID.",
      "Photo Crow に送信記録がありません。同じ ID で再試行できます。",
      "Photo Crow 找不到此发送记录。可使用相同的 ID 重试。",
      "Photo Crow에서 전송 기록을 찾지 못했습니다. 같은 ID로 다시 시도할 수 있습니다."
    ],
    OFFLINE: [
      "Откройте Photo Crow и включите клиппер.",
      "Open Photo Crow and enable the clipper.",
      "Photo Crow を開き、クリッパーを有効にしてください。",
      "请打开 Photo Crow 并启用采集器。",
      "Photo Crow를 열고 클리퍼를 켜세요."
    ],
    DENIED: [
      "Проверьте код и доступ в приложении. После отзыва нужно подключиться заново.",
      "Check the code and access in Photo Crow. If access was revoked, reconnect the extension.",
      "Photo Crow でコードとアクセス権を確認してください。アクセス権が取り消された場合は拡張機能を再接続してください。",
      "请在 Photo Crow 中检查配对码和访问权限。若权限已撤销，请重新连接扩展程序。",
      "Photo Crow에서 코드와 접근 권한을 확인하세요. 권한이 취소되었다면 확장 프로그램을 다시 연결하세요."
    ],
    INVALID_CODE: [
      "Скопируйте код целиком из Photo Crow.",
      "Copy the full code from Photo Crow.",
      "Photo Crow からコード全体をコピーしてください。",
      "请从 Photo Crow 复制完整的配对码。",
      "Photo Crow에서 코드 전체를 복사하세요."
    ],
    INVALID_REQUEST: [
      "Проверьте поля. Нужна прямая ссылка HTTP или HTTPS.",
      "Check the fields. Enter a direct HTTP or HTTPS link.",
      "入力内容を確認し、HTTP または HTTPS の直リンクを入力してください。",
      "请检查所填内容，并输入 HTTP 或 HTTPS 直链。",
      "입력 내용을 확인하고 HTTP 또는 HTTPS 직접 링크를 입력하세요."
    ],
    OP_CONFLICT: [
      "Данные отправки отличаются. Проверьте результат в приложении.",
      "Submission details differ. Check the result in Photo Crow.",
      "送信内容が一致しません。Photo Crow で結果を確認してください。",
      "发送详情不一致。请在 Photo Crow 中查看结果。",
      "전송 정보가 일치하지 않습니다. Photo Crow에서 결과를 확인하세요."
    ],
    DOWNLOAD_FAILED: [
      "Не удалось загрузить файл. Проверьте прямую ссылку.",
      "Download failed. Check the direct link.",
      "ダウンロードできませんでした。直リンクを確認してください。",
      "下载失败。请检查直链。",
      "다운로드하지 못했습니다. 직접 링크를 확인하세요."
    ],
    ADDRESS_DENIED: [
      "Недоступный адрес. Укажите прямую ссылку на общедоступный файл.",
      "Address blocked. Enter a direct link to a public file.",
      "このアドレスはブロックされています。公開ファイルの直リンクを入力してください。",
      "地址已被拦截。请输入公开文件的直链。",
      "차단된 주소입니다. 공개 파일의 직접 링크를 입력하세요."
    ],
    DOWNLOAD_LIMIT: [
      "Размер файла превышает 500 МБ.",
      "The file exceeds 500 MB.",
      "ファイルが 500 MB を超えています。",
      "文件超过 500 MB。",
      "파일이 500MB를 초과합니다."
    ],
    DOWNLOAD_TIMEOUT: [
      "Истекло время загрузки. Попробуйте ещё раз.",
      "Download timed out. Try again.",
      "ダウンロードがタイムアウトしました。再試行してください。",
      "下载超时。请重试。",
      "다운로드 시간이 초과되었습니다. 다시 시도하세요."
    ],
    DOWNLOAD_BUSY: [
      "Дождитесь завершения текущих загрузок.",
      "Wait for the current downloads to finish.",
      "ダウンロードが完了するまでお待ちください。",
      "请等待当前下载完成。",
      "현재 다운로드가 끝날 때까지 기다려 주세요."
    ],
    DOWNLOAD_CANCELLED: ["Загрузка отменена.", "Download cancelled.", "ダウンロードをキャンセルしました。", "已取消下载。", "다운로드를 취소했습니다."],
    REDIRECT_LIMIT: [
      "Слишком много перенаправлений. Укажите прямую ссылку.",
      "Too many redirects. Enter a direct link.",
      "リダイレクトが多すぎます。直リンクを入力してください。",
      "重定向次数过多。请输入直链。",
      "리디렉션이 너무 많습니다. 직접 링크를 입력하세요."
    ],
    VAULT_CHANGED: [
      "Библиотека изменилась. Откройте исходную библиотеку и проверьте результат.",
      "The library changed. Open the original library and check the result.",
      "ライブラリが変わりました。元のライブラリを開き、結果を確認してください。",
      "素材库已更改。请打开原素材库查看结果。",
      "라이브러리가 변경되었습니다. 원래 라이브러리를 열어 결과를 확인하세요."
    ],
    BRIDGE_STORAGE: [
      "Photo Crow не смог защитить ключ на этом компьютере.",
      "Photo Crow could not protect the key on this computer.",
      "このコンピューターでは Photo Crow がキーを保護できませんでした。",
      "Photo Crow 无法在此电脑上保护密钥。",
      "Photo Crow에서 이 컴퓨터의 키를 보호하지 못했습니다."
    ],
    INPUT_GONE: [
      "Ссылка не сохранилась после перезапуска Chrome. Проверьте библиотеку перед новой отправкой.",
      "The link was lost when Chrome restarted. Check the library before submitting again.",
      "Chrome の再起動でリンクが失われました。再送信する前にライブラリを確認してください。",
      "Chrome 重启后链接已丢失。请先检查素材库再重新发送。",
      "Chrome을 다시 시작하면서 링크가 사라졌습니다. 다시 보내기 전에 라이브러리를 확인하세요."
    ],
    UNAVAILABLE: [
      "Откройте библиотеку в Photo Crow.",
      "Open a library in Photo Crow.",
      "Photo Crow でライブラリを開いてください。",
      "请在 Photo Crow 中打开素材库。",
      "Photo Crow에서 라이브러리를 여세요."
    ],
    READ_ONLY: [
      "Снимок доступен только для чтения. Откройте рабочую библиотеку.",
      "This snapshot is read-only. Open a writable library.",
      "このスナップショットは読み取り専用です。書き込み可能なライブラリを開いてください。",
      "此快照为只读。请打开可写入的素材库。",
      "읽기 전용 스냅샷입니다. 쓰기 가능한 라이브러리를 여세요."
    ],
    PENDING: [
      "Сначала проверьте предыдущую отправку в расширении.",
      "Check your previous submission in the extension first.",
      "先に拡張機能で前回の送信結果を確認してください。",
      "请先在扩展程序中查看上次发送的结果。",
      "먼저 확장 프로그램에서 이전 전송 결과를 확인하세요."
    ],
    PIN_LIMIT: [
      "Можно закрепить до шести папок. Сначала открепите одну из них.",
      "Up to six folders can be pinned. Unpin one first.",
      "固定できるフォルダーは 6 件までです。先にいずれかの固定を解除してください。",
      "最多可固定六个文件夹。请先取消固定其中一个。",
      "폴더는 최대 6개까지 고정할 수 있습니다. 먼저 하나를 고정 해제하세요."
    ],
    EXPIRED: [
      "Выбор устарел. Выберите изображение ещё раз.",
      "Selection expired. Choose the image again.",
      "選択の有効期限が切れました。画像を選び直してください。",
      "选择已过期。请重新选择图片。",
      "선택이 만료되었습니다. 이미지를 다시 선택하세요."
    ],
    FAILED: [
      "Ответ не получен. Проверьте состояние отправки.",
      "No response. Check the submission status.",
      "応答がありません。送信状況を確認してください。",
      "未收到响应。请检查发送状态。",
      "응답이 없습니다. 전송 상태를 확인하세요."
    ],
  }

  globalThis.pcLocale = language => {
    const tag = String(language).replace('_', '-').toLowerCase()
    if (tag === 'zh' || /^zh-(cn|hans|sg)(-|$)/.test(tag)) return 'zh-CN'
    const base = tag.split('-')[0]
    return locales.includes(base) ? base : 'ru'
  }

  globalThis.pcText = (locale, key, value = '') => {
    const translations = Object.hasOwn(strings, key) ? strings[key] : strings.FAILED
    return translations[locales.indexOf(globalThis.pcLocale(locale))].replace('{}', () => value)
  }
})()
