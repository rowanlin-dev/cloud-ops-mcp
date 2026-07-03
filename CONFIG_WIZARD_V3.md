# CloudOps MCP 配置向导 V3 - 全自动模式

## 核心理念

**除了扫码登录，什么都不用手动。**

配置向导通过 Kimi WebBridge 控制你的真实浏览器，自动从云控制台读取所有配置信息：
- SSH 服务器信息（IP、名称）→ 从 ECS/CVM 实例列表自动读取
- AccessKey/API密钥 → 从 RAM/CAM 控制台自动创建/读取

## 使用方法

### 1. 启动 Kimi WebBridge 守护进程

```powershell
& "$env:USERPROFILE\.kimi-webbridge\bin\kimi-webbridge.exe" start
```

### 2. 启动配置向导

```bash
cd cloud-ops-mcp
npm run config
```

### 3. 在浏览器中操作

1. 打开 `http://localhost:3456`
2. 点击「阿里云全自动配置」或「腾讯云全自动配置」
3. 浏览器自动打开云控制台
4. **扫码登录**（唯一手动步骤）
5. 登录后点击「我已登录，继续」
6. 配置向导自动读取服务器实例和 AK
7. 确认配置 → 点击「生成 .env 配置文件」
8. 完成！

## 全自动流程详解

### 阿里云

```
点击按钮
  → 浏览器打开 https://ecs.console.aliyun.com/
  → 检测是否需要登录
    → 需要登录 → 显示"请扫码登录" → 用户登录后继续
    → 已登录 → 继续
  → 从 ECS 实例列表页面提取所有实例的 IP 和名称
  → 导航到 https://ram.console.aliyun.com/manage/ak
  → 尝试点击"创建 AccessKey"
  → 提取 AK/Secret
  → 自动填入配置表单
```

### 腾讯云

```
点击按钮
  → 浏览器打开 https://console.cloud.tencent.com/cvm/instance
  → 检测是否需要登录
  → 从 CVM 实例列表页面提取所有实例的 IP 和名称
  → 导航到 https://console.cloud.tencent.com/cam/capi
  → 尝试点击"新建密钥"
  → 提取 SecretId/SecretKey
  → 自动填入配置表单
```

## API 接口

| 接口 | 功能 |
|------|------|
| `GET /api/daemon-status` | 检查 Kimi WebBridge 守护进程状态 |
| `POST /api/auto-config-aliyun` | 阿里云全自动配置（ECS + AK） |
| `POST /api/auto-config-tencent` | 腾讯云全自动配置（CVM + AK） |
| `POST /api/check-login` | 检查用户是否已登录 |
| `POST /api/generate-config` | 生成 .env 文件 + 更新 WorkBuddy 配置 |

## 注意事项

1. **浏览器自动化可能需要微调**：云控制台页面结构可能变化，如果自动提取失败，配置向导会显示页面内容预览，方便排查
2. **SecretKey 可能无法自动提取**：部分云平台的安全策略会隐藏 Secret，这时需要手动复制粘贴
3. **SSH 密钥**：自动配置默认使用 `~/.ssh/id_rsa`，如果密钥路径不同，请在配置预览中手动修改
4. **多个云平台**：可以分别点击阿里云和腾讯云按钮，两边的配置都会合并到同一个 .env 文件
