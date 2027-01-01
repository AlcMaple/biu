# 在本机发布桌面版

在 Windows 上发布 Windows 包，在 Mac 上发布 Mac 包。安装包和更新清单上传到配置的自建更新站

## 第一次准备发布电脑

1. 在项目目录执行 `pnpm install --frozen-lockfile`。[环境要求](../../README.md#环境要求)
2. 换电脑时，将原 `production.env`、更新签名私钥和 SFTP 私钥恢复到用户目录的 `.config/biu/`，修改 `production.env` 中的两条私钥绝对路径。更新地址和签名私钥沿用原来的配置。只发布 Mac 时只需 SFTP 认证。[首次搭建更新站](服务器首次配置.md)
3. 执行 `pnpm release:desktop --check`，检查配置、原签名私钥和 SFTP 连接

## 每次发布

把 `package.json` 中的版本号提高到线上版本之上，更新 `dev_tools/release-notes.md`。在项目目录执行：

```sh
pnpm release:desktop
```

这条命令会检查发布条件、构建本机平台的安装包、通过 SFTP 上传，并验证线上更新清单。两台电脑可以使用同一套配置轮流发版

Windows 安装版继续从原地址检查更新。发版后，用上一版安装版检查更新并确认可以安装。Mac 和 Windows 便携版使用手动覆盖安装。[升级和卸载](升级和卸载.md)

安装包上传途中断线，等原命令退出、网络恢复后，在原电脑重新执行 `pnpm release:desktop` 即可。命令会重新构建、清理本机已退出任务的锁和临时文件，再从头上传。其他电脑的锁、仍在运行的任务和归属不明的锁都会保留。请勿把本机生成的 `publisher-id` 复制到其他电脑。若线上清单已使用该版本，版本保护仍会阻止覆盖，需先核对线上发布状态。

本机试安装时，执行 `pnpm build`，在 `dist/artifacts` 取包。[打包与安装](打包与安装.md)

## 下载页累计下载量（Apache 2.4）

统计从启用时开始，跨版本累计。仅计下载页附带 `?source=download-page` 的 Windows 安装版和 macOS DMG：GET、200、连接未异常中断、发送字节等于非零 Content-Length。重复完整下载会重复计数，带标记的分享链接也计入。无标记直链、自动更新、206 分段和断点续传不计，可能低估实际下载。服务端发送完毕不代表已保存、安装或首次启动。专用记录不含 IP、账号、设备或完整 URL

以下以 Linux 上页面目录 `/var/www/biu` 对应 `/biu/` 为例。部署前备份原页面和站点配置；按实际路径替换。只发布 index.html，不要把配置文件或记录放进站点目录

1. 在仓库根目录执行：
   ```sh
   sudo install -d -m 700 /var/lib/biu-downloads
   sudo touch /var/lib/biu-downloads/events
   sudo install -m 644 docs/release/download-page/downloads.conf /etc/apache2/biu-downloads.conf
   sudo install -m 755 dev_tools/download_count.py /usr/local/bin/biu-download-count.py
   ```
2. 在下载站 HTTPS VirtualHost 内加入 `Include /etc/apache2/biu-downloads.conf`。如原来继承全局 CustomLog，须在该虚拟主机显式保留原日志配置。执行 `sudo apache2ctl configtest && sudo systemctl reload apache2`
3. 用 `sudo crontab -e` 增加以下任务，每分钟原子更新一次。输出目录应由管理员控制，不能由上传账号写入。首次手动执行星号后的命令，确认 `/biu/downloads.json` 返回数字，再替换页面
   ```cron
   * * * * * /usr/bin/flock -n /var/lib/biu-downloads/lock /usr/bin/python3 /usr/local/bin/biu-download-count.py /var/lib/biu-downloads/events /var/www/biu/downloads.json
   ```
4. `sudo install -m 644 docs/release/download-page/index.html /var/www/biu/index.html`。下载一次完整安装包，等下一轮任务确认累计值加一。记录文件每次全量读取，需备份、监控大小，不要轮转或清空；若累计值下降会退出并保留旧值

回退：恢复原页面，删除上述定时任务和 Include，检查配置并重新加载 Apache。保留 events 和 downloads.json，方便恢复统计

## Biu Mac 识曲助手（独立 DMG）

助手面向 macOS 14.2 以上的桌面 Chrome 用户，和完整播放器独立发版。官网下载页锚点为 [Mac 识曲助手](https://biu.alcmaple.cn/biu/#mac-helper)，网页使用正式来源 `https://music.alcmaple.cn`。首次打开识曲时，每个浏览器配置只展示一次推荐；已配对时不展示。未配对不访问回环地址

在 Mac 上从仓库根目录运行：

```sh
pnpm build:mac-helper
pnpm build:web
pnpm test:mac-helper:fixture
pnpm test:mac-helper:browser
```

- 打包需要包含 Core Audio Tap 的 macOS SDK、Swift 和命令行工具。产物是 `dist/mac-helper/Biu-Mac-Helper-<版本>-universal.dmg` 及同名 `.sha256`，只有这两个文件上传下载站。默认临时签名、未经公证；指定 `BIU_HELPER_SIGN_IDENTITY` 可选本机签名身份，正式公证需另行完成。改版本时同步修改 `mac-helper/Info.plist` 和下载卡片，不覆盖旧包，不更新桌面客户端的 latest 清单
- 浏览器联调需要 Python Playwright 和 Chrome。先退出正在监听 38491 的助手。测试版 `Fixture.app` 使用独立标识、临时密钥、自动确认和合成样本，不链接真实回采，绝不可分发。测试只在隔离浏览器中预授本机访问。默认使用本地构建，设置 `BIU_TEST_PUBLIC_STATIC=1` 可验证已发布的静态资源；两种模式都模拟曲库，不代表真歌匹配、系统授权或实机快捷键验收
- 先上传 DMG 和校验值，回下载核对哈希，再原子更新下载页，最后发布网页。回退先恢复网页和下载页的旧入口，保留旧页面使用的哈希资源。用户端可在菜单栏点「停止识曲」「解除配对」，网页连接报错时可选「忘记此助手」或「改用浏览器共享」。卸载前先关闭登录启动并解除配对，再退出并移除应用
