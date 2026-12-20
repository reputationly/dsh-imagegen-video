# 创作工作台产品要求

本文件记录不能因改版、去品牌或重构而顺手删掉的产品能力。

## 硬性要求：升级提醒归主体程序统一提供，必须保留

创作插件是 **DeepSeek Harness 主体程序** 的内置工作台，随主体程序一起安装、打包和升级。用户看到的新版本提醒由主体程序现有的更新机制负责，不能由创作插件另起一套。

主体程序已经实现的提醒方式（改动前先看 `deepseek-harness` 仓库）：

- `packages/client/ui-settings-general/src/client/DesktopUpdateIndicator.tsx` 的 `DesktopUpdateIndicator` 是横向设置入口旁的版本更新指示器；收起侧栏时由同文件的 `DesktopUpdateBadge` 在 `sidebar.toggle.badge` 上显示蓝点。
- 它在 `SettingsRoot.tsx` 的设置入口 / 连接状态旁渲染，点击调用 `dshDesktop.updates.open()`，由 Electron 主进程的更新协调器打开原生更新弹窗。
- 状态包括 checking / available（“新版本”/“Update”）/ downloading / verifying / installing / ready（“安装并重启”）/ error（重试）。版本以主体程序发布渠道（nightly / stable）和主机 updater 为准；`apps/desktop/src/update-presentation.ts` 负责状态语义，`apps/desktop/src/main.ts` 负责更新检查、下载、安装。

**要求：**

1. 必须保留 DeepSeek Harness 主体程序的这套升级提醒；不得以去品牌、界面调整或插件重构为由删除或隐藏它。
2. **创作插件不得在插件面板 / 设置里再做一个独立的“发现新版”徽章、版本查询接口或自更新器**。插件不能替换主体程序，也不能把宿主更新流程绕开；一个插件级的版本提醒会和主体的更新指示器重复、混淆版本号。
3. 插件的新版本通过现有 `Suanli release`（`dist` 分支 tgz）→ 宿主升级 PR → 主体程序新版本发布带到用户；用户从主体程序的升级提醒看到更新，更新并重启后一起生效。发布链路也必须保留。
4. 需要查看更新提醒的行为/回归时，以 `deepseek-harness` 的 `apps/desktop/tests/update-presentation.spec.ts`、`update-overlay.spec.ts`、`packages/client/ui-settings-general/tests/desktop-update.client.spec.tsx` 等宿主测试为准，不在插件仓库复制一套实现。

本次教训：曾误在创作工作台头部增加插件级“发现新版”徽章和独立的 `RELEASES.txt` 查询（1.35.0-suanli.4.3），这既不合主体程序升级模型，又多出独立版本提醒；现已撤回。`scripts/verify-update-ownership.mjs` 是永久守卫：要求本文件写明主程序归属，并拒绝插件内再出现私有升级检查 / 徽章。
