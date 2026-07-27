# Bridge OpenCode Plugin

OpenCode 下游插件，将微信消息桥接到 OpenCode AI 助手。

## 功能

- 接收微信消息并转发到 OpenCode
- 将 OpenCode 响应发送回微信
- 支持文件和图片传输
- 会话上下文管理

## 文件结构

```
bridge-opencode-plugin/
├── ilink-bridge.ts           # 主插件文件
├── ilink-bridge-plugin.json  # 插件配置
└── README.md                 # 本文件
```

## 工作流程

```
微信消息 → iLink Bridge → OpenCode Plugin → OpenCode AI
                    ↑                              ↓
                    └────── 响应 ←─────────────────┘
```

## 配置

### ilink-bridge-plugin.json

```json
{
  "name": "ilink-bridge",
  "version": "1.0.0",
  "description": "iLink Bridge Plugin for OpenCode"
}
```

## 安装

1. 将文件复制到 OpenCode 插件目录:
   ```bash
   ~/.config/opencode/plugins/
   ```

2. 重启 OpenCode

## 使用

插件自动运行，当收到微信消息时：

1. 消息通过 WebSocket 到达 OpenCode
2. OpenCode 处理消息
3. 响应通过同一连接返回

### 发送文件

```typescript
// 在 OpenCode 中使用
await sendFile({
  to: "user@im.wechat",
  file: Buffer.from("..."),
  filename: "document.pdf"
})
```

### 发送图片

```typescript
await sendImage({
  to: "user@im.wechat",
  image: Buffer.from("..."),
  filename: "photo.png"
})
```

## 消息处理

插件处理以下消息类型：

- `message`: 文本消息
- `file.send`: 文件发送请求
- `file.response`: 文件发送响应

## 会话管理

每个微信用户维护独立会话：

```typescript
const sessions = new Map<string, Session>()

// 会话包含
interface Session {
  userId: string
  context: any[]
  lastActivity: Date
}
```

## 依赖

- OpenCode
- WebSocket 连接到 bridge-main

## 调试

查看日志:

```bash
tail -f ~/.config/opencode/plugins/ilink-bridge.log
```

## 常见问题

### 连接失败

检查 bridge-main 是否运行:

```bash
docker ps | grep ilink-bridge
```

### 消息未发送

检查配置中的 `app_secret` 是否匹配 bridge-main 的配置。

## License

AGPL-3.0
