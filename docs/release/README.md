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
