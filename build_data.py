#!/usr/bin/env python3
"""Scan project folders and build web/data/projects.json & web/data/projects.js.

Usage:
  python3 build_data.py           # Local build: includes data/ + private_data/
  python3 build_data.py --public  # Public CI build: ONLY includes data/ (excludes private_data/)
"""

import argparse
import json
import os
import sys

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from parser import scan_workspace


def build_data(root_dir: str = ROOT_DIR, include_private: bool = True) -> dict:
    payload = scan_workspace(root_dir, include_private=include_private)
    out_dir = os.path.join(root_dir, 'web', 'data')
    os.makedirs(out_dir, exist_ok=True)

    json_path = os.path.join(out_dir, 'projects.json')
    js_path = os.path.join(out_dir, 'projects.js')

    json_str = json.dumps(payload, ensure_ascii=False, indent=2)
    with open(json_path, 'w', encoding='utf-8') as f:
        f.write(json_str)

    # Also write compact JS file so web/index.html works cleanly as static site or file://
    compact_str = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
    with open(js_path, 'w', encoding='utf-8') as f:
        f.write('window.__PRELOADED_PROJECTS__ = ')
        f.write(compact_str)
        f.write(';\n')

    return payload


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description='建置實價登錄靜態分析資料')
    ap.add_argument('--public', action='store_true', help='僅收錄 data/ 公開建案（排除 private_data/）')
    args = ap.parse_args()

    data = build_data(include_private=not args.public)
    mode_lbl = '公開模式（僅 data/）' if args.public else '本機完整模式（含 private_data/）'
    print(f"已掃描 {len(data['projects'])} 個建案 [{mode_lbl}]：")
    for p in data['projects']:
        s = p['stats']
        priv = ' [私人]' if p.get('is_private') else ''
        print(
            f"  • {p['name']}{priv} ({p['location'] or '未標示區域'})："
            f"有效 {s['active_count']} 筆（預售 {s['presale_count']} / 買賣 {s['sales_count']}，"
            f"交屋配對 {s['matched_handover_count']}，轉售 {s['resale_count']}，解約 {s['cancelled_count']}）"
        )
    print("已輸出 web/data/projects.json 與 web/data/projects.js")
