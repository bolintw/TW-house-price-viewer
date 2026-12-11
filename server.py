#!/usr/bin/env python3
"""Zero-dependency local HTTP server for Taiwan Real Price Registration Tracker."""

import argparse
import base64
import json
import mimetypes
import os
import re
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT_DIR, 'web')
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from build_data import build_data
from parser import parse_uploaded_files, scan_workspace
from parser.moi_parser import IGNORED_DIRS, SUPPORTED_EXTS


_CACHE = {'sig': None, 'data': None}


def _workspace_signature(root_dir: str):
    items = []
    scan_roots = []
    for folder_name in ('data', 'private_data'):
        d = os.path.join(root_dir, folder_name)
        if os.path.isdir(d):
            scan_roots.append((folder_name, d, set()))
            loc_path = os.path.join(d, 'locations.json')
            if os.path.isfile(loc_path):
                try:
                    st = os.stat(loc_path)
                    items.append((folder_name, 'locations.json', '', st.st_mtime_ns, st.st_size))
                except OSError:
                    pass
    scan_roots.append(('root', root_dir, IGNORED_DIRS))

    for prefix, base, ignored in scan_roots:
        for entry in sorted(os.listdir(base)):
            if entry.startswith('.') or entry in ignored:
                continue
            full = os.path.join(base, entry)
            if not os.path.isdir(full):
                continue
            for fname in sorted(os.listdir(full)):
                if fname.startswith('.') or fname.startswith('~$'):
                    continue
                ext = os.path.splitext(fname)[1].lower()
                if ext not in SUPPORTED_EXTS:
                    continue
                fpath = os.path.join(full, fname)
                try:
                    st = os.stat(fpath)
                    items.append((prefix, entry, fname, st.st_mtime_ns, st.st_size))
                except OSError:
                    continue
    return tuple(items)


def get_projects_payload(force: bool = False):
    sig = _workspace_signature(ROOT_DIR)
    if force or _CACHE['sig'] != sig or _CACHE['data'] is None:
        payload = build_data(ROOT_DIR)
        _CACHE['sig'] = sig
        _CACHE['data'] = payload
    return _CACHE['data']


def sanitize_name(name: str, fallback: str = '匯入建案') -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', '_', (name or '').strip())
    cleaned = cleaned.strip('. ')
    if not cleaned or cleaned in IGNORED_DIRS:
        return fallback
    return cleaned


class AppHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[server] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, status: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get('Content-Length', '0'))
        if length <= 0 or length > 50 * 1024 * 1024:
            return None
        raw = self.rfile.read(length)
        return json.loads(raw.decode('utf-8'))

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == '/api/health':
            return self._send_json(200, {'ok': True, 'mode': 'server'})

        if path == '/api/projects':
            try:
                data = get_projects_payload(force=False)
                return self._send_json(200, data)
            except Exception as e:
                return self._send_json(500, {'error': str(e)})

        # Static files under web/
        rel = 'index.html' if path in ('', '/') else path.lstrip('/')
        rel = os.path.normpath(rel)
        if rel.startswith('..') or os.path.isabs(rel):
            self.send_error(403, 'Forbidden')
            return
        full_path = os.path.join(WEB_DIR, rel)
        if not os.path.isfile(full_path):
            self.send_error(404, 'Not Found')
            return

        ctype, _ = mimetypes.guess_type(full_path)
        if full_path.endswith('.js'):
            ctype = 'application/javascript; charset=utf-8'
        elif full_path.endswith('.css'):
            ctype = 'text/css; charset=utf-8'
        elif full_path.endswith('.html'):
            ctype = 'text/html; charset=utf-8'
        elif full_path.endswith('.json'):
            ctype = 'application/json; charset=utf-8'
        elif not ctype:
            ctype = 'application/octet-stream'

        try:
            with open(full_path, 'rb') as f:
                content = f.read()
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(content)))
            self.send_header('Cache-Control', 'no-cache')
            self.end_headers()
            self.wfile.write(content)
        except OSError as e:
            self.send_error(500, str(e))

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == '/api/rescan':
            try:
                data = get_projects_payload(force=True)
                return self._send_json(200, data)
            except Exception as e:
                return self._send_json(500, {'error': str(e)})

        if path == '/api/save-location':
            try:
                body = self._read_json_body()
                if not body or not body.get('projectId'):
                    return self._send_json(400, {'error': '缺少建案名稱'})
                pid = str(body['projectId']).strip()
                lat = float(body['lat'])
                lng = float(body['lng'])
                is_private = bool(body.get('isPrivate', False))
                addr = str(body.get('address', '')).strip()
                if not (-90 <= lat <= 90 and -180 <= lng <= 180):
                    return self._send_json(400, {'error': '經緯度範圍無效'})

                base_dir = os.path.join(ROOT_DIR, 'private_data' if is_private else 'data')
                os.makedirs(base_dir, exist_ok=True)
                loc_path = os.path.join(base_dir, 'locations.json')
                locs = {}
                if os.path.isfile(loc_path):
                    try:
                        with open(loc_path, 'r', encoding='utf-8') as f:
                            loaded = json.load(f)
                        if isinstance(loaded, dict):
                            locs = loaded
                    except Exception:
                        locs = {}
                locs[pid] = {
                    'lat': round(lat, 6),
                    'lng': round(lng, 6),
                    'address': addr,
                }
                with open(loc_path, 'w', encoding='utf-8') as f:
                    json.dump(locs, f, ensure_ascii=False, indent=2)
                    f.write('\n')
                get_projects_payload(force=True)
                return self._send_json(200, {'ok': True, 'saved_to': 'private_data/locations.json' if is_private else 'data/locations.json'})
            except Exception as e:
                return self._send_json(500, {'error': f'儲存座標失敗：{e}'})

        if path == '/api/upload':
            try:
                body = self._read_json_body()
                if not body or not body.get('files'):
                    return self._send_json(400, {'error': '未提供任何檔案'})

                project_name = sanitize_name(body.get('projectName', ''), fallback='匯入建案')
                save_to_disk = bool(body.get('saveToDisk', True))
                is_private = bool(body.get('isPrivate', False))

                files_bytes = {}
                for fobj in body['files']:
                    fname = sanitize_name(os.path.basename(fobj.get('name', '')), fallback='upload.xls')
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in SUPPORTED_EXTS:
                        continue
                    b64 = fobj.get('contentBase64', '')
                    if ',' in b64:
                        b64 = b64.split(',', 1)[1]
                    files_bytes[fname] = base64.b64decode(b64)

                if not files_bytes:
                    return self._send_json(400, {'error': '請上傳 .xls、.xlsx 或 .csv 格式的內政部實價登錄檔案'})

                if save_to_disk:
                    base_folder = 'private_data' if is_private else 'data'
                    target_dir = os.path.join(ROOT_DIR, base_folder, project_name)
                    os.makedirs(target_dir, exist_ok=True)
                    for fname, raw in files_bytes.items():
                        with open(os.path.join(target_dir, fname), 'wb') as out:
                            out.write(raw)
                    data = get_projects_payload(force=True)
                    matched = next((p for p in data['projects'] if p['id'] == project_name), None)
                    if not matched:
                        return self._send_json(400, {'error': '檔案已儲存，但未能解析出有效的實價登錄交易紀錄，請確認為內政部匯出格式'})
                    return self._send_json(200, {'ok': True, 'saved': True, 'project': matched, 'workspace': data})
                else:
                    proj = parse_uploaded_files(project_name, files_bytes)
                    if not proj:
                        return self._send_json(400, {'error': '未能解析出有效的實價登錄交易紀錄，請確認為內政部匯出格式'})
                    return self._send_json(200, {'ok': True, 'saved': False, 'project': proj})
            except Exception as e:
                return self._send_json(500, {'error': f'匯入失敗：{e}'})

        self.send_error(404, 'Not Found')


def find_free_port(preferred: int) -> int:
    for p in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(('127.0.0.1', p))
                return p
            except OSError:
                continue
    return preferred


def main():
    ap = argparse.ArgumentParser(description='實價登錄戶別與樓層價差分析系統')
    ap.add_argument('--port', type=int, default=8765, help='HTTP port (default: 8765)')
    ap.add_argument('--host', default='127.0.0.1', help='Bind host (default: 127.0.0.1)')
    args = ap.parse_args()

    # Build initial cache
    data = get_projects_payload(force=True)
    port = find_free_port(args.port)
    server = ThreadingHTTPServer((args.host, port), AppHandler)
    url = f'http://{args.host}:{port}'
    print(f'============================================================')
    print(f'  實價登錄價差分析系統已啟動：{url}')
    print(f'  目前已載入 {len(data["projects"])} 個建案：{[p["name"] for p in data["projects"]]}')
    print(f'  公開建案放 data/<建案名稱>/ ｜ 私人建案放 private_data/<建案名稱>/（不會推上 GitHub）')
    print(f'  按 Ctrl+C 停止伺服器')
    print(f'============================================================')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n已停止伺服器。')
        server.server_close()


if __name__ == '__main__':
    main()
