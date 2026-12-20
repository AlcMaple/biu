const { app, dialog } = require("electron");

app
  .whenReady()
  .then(async () => {
    const folder = process.argv[2] === "folder";
    const { filePaths } = await dialog.showOpenDialog({
      title: folder ? "选择沙箱音乐文件夹" : "选择沙箱歌曲",
      properties: folder ? ["openDirectory"] : ["openFile", "multiSelections"],
      filters: folder ? [] : [{ name: "音乐", extensions: ["m4a", "mp3", "flac", "wav"] }],
    });
    process.stdout.write(JSON.stringify(filePaths), () => app.quit());
  })
  .catch(() => app.exit(1));
