# Gemini 侧边栏额度显示 (Gemini Sidebar Quota)

一个极简、零违和感的油猴脚本（Tampermonkey / Violentmonkey），将 Google Gemini 网页版的 **5 小时窗口** 与 **每周总额度** 直接融入左下角侧边栏的 `Pro` 副标题行中（`Pro · ● 1% / 14%`），无需反复点开设置菜单或跳转 `/usage` 页面。

## 特性

- **原生 Material 3 融入感**：无多余边框和底色，直接贴合在左下角账号名下方的 `Pro` / `Ultra` 副标题行（免费版账号则自动显示在用户名下方），**绝不挤压右侧设置齿轮按钮**；侧边栏收起时自动隐藏。
- **柔和状态指示**：默认使用 Gemini 原生蓝（`#a8c7fa`），用量超过 `55%` 转为柔和琥珀色，超过 `80%` 转为浅红色。
- **悬停看重置时间 / 点击即刷新**：鼠标移到额度数字上弹出 Material 3 详情卡片，展示 5 小时窗口与每周额度的进度条、精确重置时间与倒计时，以及「刷新」和「详情 ↗」直达入口；直接左键点击额度即可手动刷新。
- **静默自动更新**：直接调用 Gemini 网页自身的同源用量接口（GraphQL 主通道 + `batchexecute` 备用通道），**不弹窗、不打开后台标签页**；每次 Gemini 回复完成后自动静默刷新，闲置每 5 分钟兜底刷新。
- **多账号 & 深浅色自适应**：按 `/u/0/`、`/u/1/` 分别缓存数据，自动同步 Gemini 的深色/浅色主题。
- **安全与隐私**：零第三方请求、零外发数据、无需额外 `GM_*` 权限，严格遵循 Gemini 的 Trusted Types 安全策略。

## 安装方式

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/) 扩展。
2. 点击下面的一键安装链接，油猴扩展会自动弹出安装确认页：
   - **[点击一键安装 gemini-sidebar-quota.user.js](https://raw.githubusercontent.com/MillioApaski/gemini-sidebar-quota/main/gemini-sidebar-quota.user.js)**
3. 刷新 [https://gemini.google.com/](https://gemini.google.com/) 即可生效。

## License

MIT
