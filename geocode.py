#!/usr/bin/env python3
"""Batch-geocode any projects missing coordinates into data/locations.json or private_data/locations.json.

Uses free, keyless geocoding services (ArcGIS World Geocoder with OpenStreetMap Nominatim fallback).
Usage:
  python3 geocode.py           # Geocode missing projects in both data/ and private_data/
  python3 geocode.py --public  # Only geocode public projects in data/
"""

import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from parser import scan_workspace


def _http_get_json(url: str, timeout: int = 10):
    req = urllib.request.Request(
        url,
        headers={'User-Agent': 'TW-House-Price-Viewer/1.0 (local-geocoder)'},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def geocode_taiwan_address(query: str):
    """Query ArcGIS World Geocoder first, then OpenStreetMap Nominatim as fallback."""
    if not query:
        return None
    # 1. ArcGIS World Geocoder (free, no key, strong Taiwan street accuracy)
    try:
        q = urllib.parse.urlencode({
            'SingleLine': query,
            'countryCode': 'TWN',
            'maxLocations': 1,
            'f': 'json',
        })
        data = _http_get_json(
            f'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?{q}'
        )
        cands = data.get('candidates') or []
        if cands and cands[0].get('score', 0) >= 65:
            loc = cands[0]['location']
            lat, lng = float(loc['y']), float(loc['x'])
            if 21.5 <= lat <= 25.6 and 119.0 <= lng <= 122.3:
                return {'lat': round(lat, 6), 'lng': round(lng, 6), 'provider': 'arcgis'}
    except Exception:
        pass

    # 2. OpenStreetMap Nominatim fallback
    try:
        q = urllib.parse.urlencode({
            'q': query,
            'countrycodes': 'tw',
            'format': 'json',
            'limit': 1,
        })
        data = _http_get_json(f'https://nominatim.openstreetmap.org/search?{q}')
        if data:
            lat, lng = float(data[0]['lat']), float(data[0]['lon'])
            if 21.5 <= lat <= 25.6 and 119.0 <= lng <= 122.3:
                return {'lat': round(lat, 6), 'lng': round(lng, 6), 'provider': 'nominatim'}
    except Exception:
        pass

    return None


def load_json_dict(path: str) -> dict:
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, 'r', encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def save_json_dict(path: str, obj: dict):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write('\n')


def main():
    ap = argparse.ArgumentParser(description='自動查詢新建案經緯度並寫入 locations.json 快取')
    ap.add_argument('--public', action='store_true', help='僅處理 data/ 公開建案')
    ap.add_argument('--force', action='store_true', help='強制重新查詢所有建案座標')
    args = ap.parse_args()

    ws = scan_workspace(ROOT_DIR, include_private=not args.public)
    pub_path = os.path.join(ROOT_DIR, 'data', 'locations.json')
    priv_path = os.path.join(ROOT_DIR, 'private_data', 'locations.json')
    pub_locs = load_json_dict(pub_path)
    priv_locs = load_json_dict(priv_path)

    updated_pub = False
    updated_priv = False

    for p in ws['projects']:
        if p.get('coords') and not args.force:
            print(f"  [已有快取] {p['name']}: ({p['coords']['lat']}, {p['coords']['lng']})")
            continue

        queries = []
        if p.get('representative_address'):
            queries.append(p['representative_address'])
        if p.get('location') and p.get('official_name'):
            queries.append(f"{p['location']} {p['official_name']}")

        found = None
        for q in queries:
            found = geocode_taiwan_address(q)
            if found:
                break
            time.sleep(0.6)

        if found:
            entry = {
                'lat': found['lat'],
                'lng': found['lng'],
                'address': p.get('representative_address', ''),
            }
            if p.get('is_private'):
                priv_locs[p['id']] = entry
                updated_priv = True
            else:
                pub_locs[p['id']] = entry
                updated_pub = True
            print(f"  [查詢成功] {p['name']} ({found['provider']}): ({found['lat']}, {found['lng']})")
        else:
            print(f"  [查無座標] {p['name']}（建議手動貼上 Google Maps 座標至 locations.json）")
        time.sleep(1.0)

    if updated_pub:
        save_json_dict(pub_path, pub_locs)
        print(f"已更新 {pub_path}")
    if updated_priv:
        save_json_dict(priv_path, priv_locs)
        print(f"已更新 {priv_path}")


if __name__ == '__main__':
    main()
