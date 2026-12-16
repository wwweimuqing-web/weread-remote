# WeRead Remote · 微信读书遥控器

电脑上看微信读书，靠回椅背就够不到鼠标了？用手机扫一下码，就能翻页、选中热门划线、看书友想法。手边没有手机，也可以按蓝牙耳机，或者对着摄像头轻轻歪头翻页。

**[免安装试用](https://wwweimuqing-web.github.io/weread-remote/demo.html) · [下载 Chrome / Edge 扩展](https://github.com/wwweimuqing-web/weread-remote/releases/latest) · [交流和反馈](https://github.com/wwweimuqing-web/weread-remote/discussions)**

[![电脑阅读页和手机触控板的交互演示](docs/preview.png)](https://wwweimuqing-web.github.io/weread-remote/demo.html)

演示使用示例文字和模拟评论，在当前页面内运行，不需要登录、扫码或打开摄像头。实际使用时，书在电脑上，手机只显示遥控器。

## 安装和连接

1. 在 [Releases](https://github.com/wwweimuqing-web/weread-remote/releases/latest) 下载 `WeRead-Remote-v0.4.0.zip`，解压到你准备长期保留的目录。
2. 在 Chrome 打开 `chrome://extensions/`，或在 Edge 打开 `edge://extensions/`。开启「开发者模式」，点「加载已解压的扩展程序」，选择解压后的 **`extension` 文件夹**。
3. 打开[微信读书](https://weread.qq.com/)中的一本书，点浏览器工具栏里的 WeRead Remote。在侧边栏用手机扫描二维码，选「翻页」或「触控板」。默认云端模式无需安装手机应用或启动本地服务。

已有旧版的用户可以把新文件解压到原来的插件目录，点扩展管理页的「重新加载」，刷新阅读页并重新扫码。

## 三种操作方式

- **手机**　「翻页」模式下轻点上下区域或左右滑动。点「触控板」，手指滑动就能移动阅读光标。选不准时直接点「上一句」「下一句」。
- **蓝牙耳机**　在侧边栏开启媒体键，默认按一下往后翻，快速按两下往前翻。也可切换 AirPods 和传统三键模式，具体行为取决于设备发送的媒体键。
- **电脑摄像头**　授权后可以用歪头和手势操作，摄像头画面在本地处理。默认切走页面后暂停摄像头。

微信读书网页版支持划线与想法。起点、晋江、番茄、纵横、AO3、知乎等页面可以使用翻页或滚动。其他网页可在侧边栏点击「在当前网站启用遥控」单独授权。网站布局、摄像头角度和光线都会影响实际效果。

### 读书和看想法

| 要做什么 | 摄像头 | 手机 |
| --- | --- | --- |
| 翻页 | 食指水平轻拨，或歪头 | 「翻页」模式点上下区域或左右滑。触控板底部也可翻页 |
| 选一句 | 比 👌 查看，松手后再比切换，末句后退出 | 在触控板滑动，电脑光标靠近划线会高亮，抬手后再轻点。也可按「上一句」「下一句」选中，再按「看想法」 |
| 看更多评论 | 伸出食指和中指，收起无名指和小指，向下拨。侧边栏可反转方向 | 想法打开后，单指上滑看更多，下滑往回看 |
| 换句接着看 | 松手后再比 👌 | 点「上一句」「下一句」，已打开的想法会跟着切换 |
| 跟划 | 👍 | 「我也划」 |
| 关闭想法 | 五指张开保持半秒 | 在触控板双指同时轻点，或按「关闭想法」 |

想法面板打开时，原来的翻页指令会滚动评论，包括耳机按键。浏览到底不会自动翻书。手机在收到电脑回复后更新操作提示。想用双指和张掌，请开启「想法手势」并关闭「激光笔模式」。正在输入文字时，插件暂停执行阅读操作。

## 可选的局域网模式

手机和电脑连同一 Wi-Fi。从仓库下载源代码，在安装了 Node.js 的电脑上进入项目根目录，执行 `npm ci`，再运行 `npm start`。Mac 用户完成依赖安装后，也可以双击 `双击启动手机遥控服务.command`。保留终端窗口，在侧边栏选择「局域网本地桥接」，扫侧边栏里的二维码。

## 隐私与安全声明（Privacy Policy）

* **摄像头画面 100% 本地离线处理**：所有 MediaPipe WASM 引擎与 `.task` 模型均已随插件打包在本地，视频流仅在用户浏览器本地内存中实时推理，**绝不采集、存储或向任何服务器上传图像、视频或生物特征数据**。
* **手机云端遥控**：默认使用 10 位随机房间码。遥控通道传输连接标识、阅读指令、触控板相对位移与操作状态（例如想法是否打开），不传输书名、正文、评论内容或账号 Cookie。如希望遥控指令只在局域网传输，可在侧边栏切换为「局域网本地桥接」并运行 `npm start`。

---

## 开发者本地构建与校验

```bash
npm ci
npm run build:assets   # 生成图标、复制 uqr 与 MediaPipe 离线资源
npm run verify         # 运行 9 组自动化测试（Manifest/语法/状态机/LAN/MQTT 闭环）
npm start              # 可选：启动本地局域网 8787 桥接服务
```

## English

WeRead Remote is an open-source Chrome and Edge extension for turning pages with a phone, Bluetooth media buttons or offline camera gestures. Use the phone as a touchpad to browse highlighted passages and reader comments on WeRead. [Try the simulated reader](https://wwweimuqing-web.github.io/weread-remote/demo.html) or [download the extension](https://github.com/wwweimuqing-web/weread-remote/releases/latest), unzip it, and load the `extension` directory in developer mode.
