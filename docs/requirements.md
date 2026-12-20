# 创作工作台产品要求

本文件列出不能因“去品牌”“交互优化”“重构”而顺手删掉的产品能力。新的实现必须同时保留这些能力，并由 `pnpm test` 里的自动化守卫守住。

## 硬性要求：必须保留升级提醒

创作插件随小助手一起安装，但用户仍需能知道有没有更新的版本。**升级提醒（更新检查 + 有新版时的可见提醒）是硬性要求，以后不准删除或关闭。**

必须满足：

1. 打开创作工作台时、页面再次可见时以及定时周期中检查是否有比当前构建更新的版本；检查失败不能影响创作工作台本身。
2. 发现更新时，必须在工作台头部给出可见的版本提醒（显示最新版本，至少能打开当前版本 / 最新版本信息）。
3. 提醒里必须说明升级方式：创作插件随小助手一起更新、需要更新并重启小助手；不得暗示插件正在自行替换宿主安装包。
4. 版本信息必须来自当前 fork 的 `dist` 发布清单 `RELEASES.txt`（见 `src/update-check.ts`），不能恢复旧版指向 `q253595422/*` GitHub Release API 的路径：那是被并入前的另一个仓库，而且不认本 fork 的 `.suanli.N` 构建号。
5. 检查来源不可达时，不能把“没有响应”伪装成“已是最新版本”；后台提醒静默重试，不能影响创作工作台。

相关实现：`src/update-check.ts`、`UPDATE_API.check`（`/api/dsh-imagegen/update/check`）、`ImageGenApi.updateCheck()`、`ImageGenPanel` 头部的 `[data-update-available]` 提醒。自动检查间隔为 30 分钟，并在页面重新可见时补查。

守卫：`scripts/verify-update-reminder.mjs` 会在 `pnpm test` 中运行；只要检查接口、头部提醒或这条要求被删掉，测试直接失败。

验收截图：[创作头部的升级提醒](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/13-upgrade-reminder.png)、[升级提醒详情](/Users/reputationly/Desktop/code/agent/dsh-imagegen-video/docs/images/acceptance/14-upgrade-reminder-details.png)。
