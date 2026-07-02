#!/bin/bash
# 把编译好的插件(main.js/manifest.json/styles.css)拷进 Obsidian 插件目录。
# 用法: ./install.sh /path/to/YourVault/.obsidian/plugins/<plugin-id>
#   或: export OBSIDIAN_PLUGIN_DIR=/path/to/.../plugins/<plugin-id> && ./install.sh
set -e
cd "$(dirname "$0")"
DEST="${1:-$OBSIDIAN_PLUGIN_DIR}"
if [ -z "$DEST" ]; then
  echo "用法: ./install.sh <你的库路径>/.obsidian/plugins/<plugin-id>"
  echo "或先: export OBSIDIAN_PLUGIN_DIR=... 再运行"
  exit 1
fi
if [ ! -f main.js ]; then echo "没找到 main.js，先运行 npm run build"; exit 1; fi
mkdir -p "$DEST"
cp main.js manifest.json styles.css "$DEST/"
echo "已安装到：$DEST"
