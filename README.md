# surge-esim-transfer-mitm

面向 Surge（macOS / iOS）的 **Apple Entitlement v2（双向 `gzip` JSON 数组）协议调试模块基础设施**。

默认处于**只读观测模式**：

- 仅针对指定的 Entitlement 域名启用 `[MITM]`，**不使用通配符 `*`**，避免误拦截 GSMA SM-DP+ 域名（如 `*.go-esim.com`）导致 `-67843` 根证书错误。
- 请求脚本内置零依赖纯 JS 的 RFC 1951/1952 `gzip` / `gunzip`、`CRC32`、UTF-8 编解码与 `EID`（ISO 7064 `mod 97 == 1`）/ `IMEI`（Luhn）校验函数，适配 Surge `binary-body-mode=true`（JavaScriptCore）。
- 响应脚本以**只读方式**解析 JSON 数组，在捕获到 `alt-smdp-fqdn` 时通过 `$notification.post` 弹出 `LPA:1$<alt-smdp-fqdn>$`（支持点击通知一键复制到剪贴板），并写入 `$persistentStore` 以便后续回查，同时对非 `[6000, 6100, 6302]` 状态码告警。
- 请求脚本保留 `customMapper` 扩展钩子，可在本地按需注入自定义 JSON 映射逻辑（含自动保护 `postChallenge` 阶段不被修改）。

## 目录结构

```text
surge-esim-transfer-mitm/
├── modules/
│   ├── entitlement-debug.sgmodule        # 远程托管 URL 版本
│   └── entitlement-debug-local.sgmodule  # Surge Mac 本地脚本引用版本
├── scripts/
│   ├── gzip-json-request.js              # 纯 JS gzip/gunzip + 校验 + 请求观测/映射钩子
│   └── entitlement-response-logger.js    # 只读响应监听器（提取 LPA 信息与状态码）
├── test/
│   ├── fixtures/sample-entitlement-flow.json  # 全脱敏合成协议夹具
│   └── module.test.mjs                   # Node.js 原生单元测试
├── package.json
└── README.md
```

## 导入到 Surge

### 方式 A：Surge Mac 本地导入

1. 将 `scripts/gzip-json-request.js` 和 `scripts/entitlement-response-logger.js` 复制到 Surge Mac 配置目录（与 `.sgmodule` 同级）。
2. 在 Surge Mac 中导入 `modules/entitlement-debug-local.sgmodule` 并启用。
3. **每次修改脚本或模块参数后，在 Surge 中执行 Reload 配置 / 重新加载外部资源**，新代码才会生效。

### 方式 B：远程 URL 导入

1. 在 Surge 的 **模块 → 安装新模块** 中直接填入以下 Raw URL：
   ```text
   https://raw.githubusercontent.com/iniwex5/surge-esim-transfer-mitm/main/modules/entitlement-debug.sgmodule
   ```
2. 默认 `script_base_url` 已指向 `https://raw.githubusercontent.com/iniwex5/surge-esim-transfer-mitm/main/scripts`（如需 fork 自托管，改为你自己的 Raw 脚本目录 URL，不含末尾 `/`）。
3. 更新脚本后，在 Surge 模块列表中点击刷新外部资源 / Reload 生效。

## 模块参数说明

| 参数 | 默认值 | 说明 |
|---|---|---|
| `host` | `ios.es.2degreesmobile.co.nz` | 目标 Entitlement 服务器域名；`[MITM]` 严格限定为该域名 |
| `dry_run` | `true` | `true` 时即使挂接了 `customMapper` 也只记录日志、不修改请求体 |
| `target_eid` | 空 | 可选，供本地 `customMapper` 使用（脚本内置 `isValidEid` `mod 97 == 1` 校验） |
| `target_imei` | 空 | 可选，供本地 `customMapper` 使用（脚本内置 `isValidImei` Luhn 校验） |
| `rewrite_step3` | `true` | 可选开关，供本地 `customMapper` 判断是否同时处理预检阶段 |
| `script_base_url` | `https://raw.githubusercontent.com/iniwex5/surge-esim-transfer-mitm/main/scripts` | 仅远程版 `.sgmodule` 使用 |

## 响应通知一键复制与持久化

`scripts/entitlement-response-logger.js` 在捕获到 `alt-smdp-fqdn` 或 `iccid-profile` 时：

- 通过 `$notification.post(..., { action: "clipboard", text: lpaCode })` 发送系统通知（需 **Surge iOS 5.11.0+ / Mac 5.7.0+**），点击通知即可将 `LPA:1$<alt-smdp-fqdn>$` 复制到剪贴板。
- 通过 `$persistentStore.write` 持久化保存最近一次结果（防止划掉通知后丢失）：
  - `entitlement_last_lpa_code`：最近一次提取的 `LPA:1$<alt-smdp-fqdn>$` 字符串（仅在存在 `alt-smdp-fqdn` 时写入）。
  - `entitlement_last_profile_json`：包含 `lpa_code`、`alt_smdp_fqdn`、`iccid`、`use_ds`、`profile_released`、`status`、`host`、`updated_at` 的 JSON 字符串。

## MITM 与 SM-DP+ 注意事项

- 请确认主配置 `[MITM]` 中未开启全局通配符 `*`；如果确需抓包其他域名，请显式排除 SM-DP+（例如 `hostname = *, -*.go-esim.com`）。
- 仅在 `ios.es.2degreesmobile.co.nz` 这一类使用公网 WebPKI 证书的 Entitlement 域名上启用脚本。
- 若响应通知返回了 `alt-smdp-fqdn`（如 `use-ds=false`），可在等待 15~30 秒后使用 `LPA:1$<alt-smdp-fqdn>$` 向对应 SM-DP+ 拉取。

## 自定义扩展钩子

`scripts/gzip-json-request.js` 导出 `processRequest(request, argStr, env, customMapper)`：

- `customMapper(actions, cfg, meta)` 接收解压后的 JSON 数组、解析后的参数和阶段信息（`step`、`actionNames`、`wasGzipped`、`host`）。
- 包含 `postChallenge` 的请求在调用 `customMapper` 前会被自动跳过并原样放行。
- 返回 `{ changed: true, actions, note }` 且 `dry_run=false` 时，脚本会自动完成 JSON 序列化、按原编码重封 `gzip` 并大小写不敏感地更新 `content-length`。

## 本地测试

仓库零外部依赖，仅需 Node.js >= 20：

```bash
npm test
```

所有测试夹具均为合成脱敏数据，不包含任何真实用户标识或签名。
