# PR #1 P0 implementation and acceptance tracker

基线：`bd5767f`。记录截至 `569dd70` 的源码实现。**已实现**仅表示相关核心源码已接入，不表示跨平台构建、真机或完整测试已通过；**部分实现**不可视为验收完成。所有实际验收项仍需相应环境验证。

| P0 | 事项 | 实现状态 | 证据 / 剩余验收 |
|---|---|---|---|
| 01 | 统一 Manifest Schema、类型及校验器 | 已实现 | JSON Schema、Swift、TS、共享 JS 与 Android prepare.js；各平台构建待验证 |
| 02 | app.jsx 唯一入口 | 已实现 | 显式启用且只接受 app.jsx；直接校验测试 |
| 03 | 编辑器创建时自动启用 | 部分实现 | Web Studio 已接入，原生编辑器未统一 |
| 04 | 删除、禁用、恢复 | 部分实现 | Web Studio 删除同步 manifest；独立禁用/恢复及原生操作待补 |
| 05 | 导入导出、Gallery、更新及旧项目 | 部分实现 | 归档资源类型与 manifest 兼容代码；完整回归待执行 |
| 06 | 真实 Babel 与持久环境 | 已实现 | 使用仓库原始 Babel 7.17.6 直接验证计数器、Fragment、函数组件 |
| 07 | 增量渲染 | 已实现 | key/type 协调与 DOM 复用；模拟 DOM 测试 |
| 08 | 稳定 key 及局部状态 | 已实现 | key 与持久会话；直接测试 |
| 09 | 焦点、光标、选区、滚动、IME | 部分实现 | 保留节点及输入处理；真实浏览器/IME 回归待做 |
| 10 | 事件队列 | 已实现 | 有界 FIFO、逐事件超时；跨浏览器验收待做 |
| 11 | 暂停恢复关闭及异步生命周期 | 部分实现 | epoch 拒绝过期结果、关闭清理；原生前后台生命周期待补 |
| 12 | 资源预算、终止、恢复及 Worker 重建 | 部分实现 | 预算、超时终止与宿主重启；完整异常覆盖待做 |
| 13 | $import 共享模块 | 已实现 | 真实 Babel 模块编译、直接调用测试；实际 Worker 验证待做 |
| 14 | 复用 JSX 标签、通用属性 | 部分实现 | 基础 DOM 映射；与原生 JSX 逐项对照待补 |
| 15 | 输入、滚动、选择、表单 | 部分实现 | 基础标签映射及事件；完整表单/可访问性测试待做 |
| 16 | 图片、图标、列表、导航、响应式 | 部分实现 | 基础布局、资源及列表；图标、导航及适配不全 |
| 17 | WebView 内联及本地资源 | 部分实现 | 离线宿主与包内加载器；实际引擎验证待做 |
| 18 | JSX 与 WebView 混合布局 | 部分实现 | 渲染器可挂载子界面；真实混合布局待测 |
| 19 | 保留 WebView 实例及网页状态 | 已实现 | 同 key 且内容不变时复用；模拟测试 |
| 20 | WebView、app.jsx、宿主双向通信 | 部分实现 | 受限子界面入站消息；出站及授权原生桥待补 |
| 21 | HTML/CSS/JS/字体/图片资源 | 部分实现 | 本地资源读取、MIME 映射、限制；完整 CSS 引用和归档回归待做 |
| 22 | Widgets 列表自动打开 | 部分实现 | Apple、Android 源码已接入；Windows/Linux 待做 |
| 23 | 系统桌面 Widget 默认跳转 | 部分实现 | Apple owner URL、Android 原有 package 回跳接入；实际点击未测 |
| 24 | 保留显式链接及操作 | 部分实现 | 保留旧优先路径；实际 WidgetKit、Android hit-test 回归待做 |
| 25 | 页面、参数、实例信息 | 部分实现 | Apple 稳定 owner、path、params；其他平台及实例上下文待补 |
| 26 | $ui 完整 API | 部分实现 | 请求包装及能力声明基础；实际宿主命令处理未完成 |
| 27 | 原有 Preview 和代码编辑 | 部分实现 | 保留原入口，Apple/Android 编辑入口；全平台回归待做 |
| 28 | 退出与失败恢复 | 部分实现 | Apple 宿主退出及重启、Android 返回/错误恢复；所有平台待验 |
| 29 | iOS/iPadOS WKWebView | 已实现 | app-only WKWebView + fullScreenCover；未编译/真机验收 |
| 30 | macOS WKWebView | 已实现 | 独立窗口、可选全屏；未编译/真机验收 |
| 31 | Android WebView | 已实现 | app-only Compose WebView、系统返回；未编译/真机验收 |
| 32 | Windows WebView2 | 待实现 | 未接入原生宿主 |
| 33 | Linux WebView | 待实现 | 未接入原生宿主 |
| 34 | Web Studio 沙盒交互预览 | 部分实现 | 编辑 app.jsx 时交互 JSX 预览；浏览器中嵌入 WebView 未启用 |
| 35 | 能力检测与降级 | 部分实现 | 旧项目原入口及未授权方法拒绝；各平台能力矩阵待做 |
| 36 | storage/file/system/network 复用 | 待实现 | 原生权限桥未开放 |
| 37 | 权限与安装身份 | 部分实现 | Apple owner、Android installation 路由；权限桥待补 |
| 38 | 数据、缓存、Cookie、WebView 隔离 | 部分实现 | Apple nonpersistent 与 opaque origin；跨平台隔离测试待做 |
| 39 | 远程页面未授权禁止原生 API | 部分实现 | 目前不授予原生能力，导航限制；未来授权桥及攻击回归待做 |
| 40 | 路由、资源路径、来源、撤销 | 部分实现 | 严格路由/安全文件读取/消息来源限制；权限撤销待做 |
| 41 | 共享数据及 Widget 刷新 | 待实现 | 原生 storage 与 reload 桥未完成 |
| 42 | 后台不初始化 WebView/打开界面 | 已实现 | 宿主在 app target/Activity，WidgetKit 只产生 URL；运行时回归待做 |
| 43 | 真实 Babel 和 Node 套件 | 部分实现 | 真实 Babel 直接测试通过；完整 Node 测试未运行 |
| 44 | Chromium/WebKit/Firefox | 待验收 | 未运行真实浏览器套件 |
| 45 | 原生构建及设备验收 | 待验收 | 无 Xcode/Gradle/Windows/Linux 完整构建及设备测试 |
| 46 | 旧 Widget/点击/Gallery/归档回归 | 待验收 | 未执行完整回归 |
| 47 | 越权、恶意内容、异常终止测试 | 部分实现 | 已有直接测试及拒绝过期结果、资源限制；攻击矩阵待完成 |
| 48 | 计数器/待办/混合 WebView 示例 | 部分实现 | 计数器测试样例；独立待办和混合演示待补 |
| 49 | API Catalog、文档、AI Skills | 部分实现 | 运行接口文档更新；Catalog/Skills 尚未统一 |
| 50 | 启动、内存、安装体积、渲染性能 | 待验收 | 未进行可信基线对比 |

## Validation limits

- Direct JavaScript tests and simulated DOM tests ran in an isolated JS evaluator; original bundled Babel 7.17.6 was retrieved from the Git blob and used for actual JSX transforms.
- The checkout could not be cloned in the available environment because GitHub DNS/network access failed. Full Node, browser, Xcode, Gradle and desktop builds and device checks were not run.
- Do not merge before native API authorization, remaining hosts, security/regression coverage and device acceptance are completed.
