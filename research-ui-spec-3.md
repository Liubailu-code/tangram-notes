# 工作台交互与持久化修订 · 2026-11-26

先调研再实现。本轮覆盖未归类、树导航、收藏夹、颜色、跨平台提示和接收保存链路。

## 依据与取舍

- [Atlassian 拖拽设计](https://atlassian.design/components/pragmatic-drag-and-drop/design-guidelines/)：嵌套目标需要整行高亮，折叠节点稳定悬停约 500ms 后展开；完成后目标保持展开。本应用采用 300ms（本产品的取舍），进入即预取，计时不随 dragover 或行内子元素切换重启。只提供“放入”落点，避免虚假的前后排序线。
- [W3C Tree View](https://www.w3.org/WAI/ARIA/apg/patterns/treeview/)：展开、选择、焦点应有一致含义。独立箭头展开，整行选择，键盘箭头导航；拖动之外保留“移动到”按钮。
- [Raindrop 收藏夹](https://help.raindrop.io/collections/)：层级文件夹负责组织收藏，条目保留其来源。本应用收藏是引用：从知识树或未归类拖入是添加引用，从收藏夹拖到另一夹是移动引用，同一知识仍可被多个夹收藏。内置星标单独处理，删除收藏夹不删除知识。
- [Material 颜色角色](https://m3.material.io/styles/color/the-color-system/key-colors-tones)：容器底色与文字颜色分开。采用整行低浓度染色，选中与落点用独立描边；所有层级可自行标色，无显式颜色时继承父色。导航图标统一为相同尺寸、描边的 SVG。
- [MDN ctrlKey](https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/ctrlKey)、[metaKey](https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/metaKey)：Windows/Linux 使用 Ctrl，macOS 使用 Command，统一函数生成所有用户可见快捷键。常规提示以动作和上传范围为主。
- [SQLite 事务](https://www.sqlite.org/transactional.html)：内容、附件引用、事件和后续任务必须在同一事务提交。接收接口返回前先持久化，模型建议与 OCR 进入可恢复队列。请求幂等，重试不重复保存；非法批次不留下部分节点。

## 完整动线

1. 录入文字和图片，可指定位置，点击“保存”；保存完成后再后台整理。
2. 未归类列表提供明确拖动手柄；打开后的详情也提供可拖动卡片与“移动到”。
3. 拖到树行即预览“放入”，稳定悬停展开；放下后刷新并保留展开。
4. 收藏夹支持子夹、空态、引用跨夹移动、夹子移动到父夹或最外层；所有操作显示成功或错误并刷新。
5. 保存失败保留输入，处理失败保留原始内容；重启恢复队列。用独立测试库验证事务回滚、幂等、重启、附件、收藏层级及事件重放。
