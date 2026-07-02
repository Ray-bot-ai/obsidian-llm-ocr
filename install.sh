#!/bin/bash
# 把编译好的插件（3 个文件）拷进 Obsidian vault 的插件目录。只拷成品，不拷源码/node_modules。
set -e
cd "$(dirname "$0")"
VAULT_PLUGINS="/Users/yangrui/Library/Mobile Documents/iCloud~md~obsidian/Documents/史料及已有研究/.obsidian/plugins"
DEST="$VAULT_PLUGINS/llm-ocr"
if [ ! -f main.js ]; then echo "没找到 main.js，先运行 npm run build"; exit 1; fi
mkdir -p "$DEST"
cp main.js manifest.json styles.css "$DEST/"
echo "已安装到：$DEST"
echo "去 Obsidian → 设置 → 第三方插件 启用（已启用则禁用再启用以重载）。"
