#!/bin/bash
cd "$(dirname "$0")"
PORT=8765
echo "正在啟動實價登錄分析網頁..."
(sleep 1.2 && open "http://127.0.0.1:${PORT}") &
python3 server.py --port ${PORT}
