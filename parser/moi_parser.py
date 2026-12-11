"""Parser and normalizer for Taiwan MOI Real Price Registration (內政部實價登錄) exports."""

import datetime
import json
import os
import re
from collections import Counter, defaultdict

from .xls_reader import read_spreadsheet_bytes, read_spreadsheet_file


FULLWIDTH_TRANS = str.maketrans(
    '０１２３４５６７８９ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ－＿／　',
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_/ '
)

CN_DIGITS = {'零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}

IGNORED_DIRS = {'data', 'private_data', 'parser', 'web', 'node_modules', '__pycache__', '.git', '.github', '.venv', 'venv', 'dist', 'build'}
SUPPORTED_EXTS = {'.xls', '.xlsx', '.csv'}


def normalize_text(s) -> str:
    if s is None:
        return ''
    return str(s).translate(FULLWIDTH_TRANS).strip()


def parse_number(s):
    if s is None or s == '':
        return None
    cleaned = normalize_text(s)
    cleaned = re.sub(r'[,元坪萬%\s]', '', cleaned)
    if not cleaned or cleaned in ('-', '--', 'N/A'):
        return None
    try:
        return float(cleaned)
    except ValueError:
        m = re.search(r'-?\d+(?:\.\d+)?', cleaned)
        return float(m.group(0)) if m else None


def parse_cn_int(s: str):
    s = normalize_text(s).replace('層', '').replace('樓', '').replace('F', '').replace('f', '').strip()
    if not s:
        return None
    if re.fullmatch(r'-?\d+', s):
        return int(s)
    if s.startswith('地下'):
        sub = parse_cn_int(s[2:])
        return -sub if sub is not None else -1
    if s.startswith('B') and s[1:].isdigit():
        return -int(s[1:])
    if s == '十':
        return 10
    if '十' in s:
        parts = s.split('十', 1)
        tens = CN_DIGITS.get(parts[0], 1) if parts[0] else 1
        ones = CN_DIGITS.get(parts[1], 0) if parts[1] else 0
        return tens * 10 + ones
    if s in CN_DIGITS:
        return CN_DIGITS[s]
    return None


def parse_floor_info(raw: str):
    """Parse 樓別/樓高 like '13/22' or '十三層/二十二層' or '二層，三層/二十二層'."""
    s = normalize_text(raw)
    if not s:
        return None, None, False
    parts = s.split('/')
    fl_part = parts[0].strip()
    tot_part = parts[1].strip() if len(parts) > 1 else ''
    total_floors = parse_cn_int(tot_part)

    sub_floors = [p.strip() for p in re.split(r'[,，、;；]', fl_part) if p.strip()]
    parsed_floors = []
    for sf in sub_floors:
        if any(k in sf for k in ('夾層', '屋頂', '騎樓', '陽台', '露台', '防空', '見其他')):
            continue
        val = parse_cn_int(sf)
        if val is not None:
            parsed_floors.append(val)

    if not parsed_floors:
        return None, total_floors, False
    unique_fls = sorted(set(parsed_floors))
    return unique_fls[0], total_floors, len(unique_fls) > 1


def parse_roc_date(raw: str):
    """Parse ROC date like '113/08/26' or '1130826' or ISO '2024-08-26'."""
    s = normalize_text(raw)
    if not s:
        return None, '', ''
    m = re.match(r'^(\d{2,4})[/\-.](\d{1,2})[/\-.](\d{1,2})$', s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        ad_y = y + 1911 if y < 1900 else y
        roc_y = y if y < 1900 else y - 1911
        try:
            dt = datetime.date(ad_y, mo, d)
            return dt.isoformat(), f'{roc_y}/{mo:02d}/{d:02d}', f'{roc_y}/{mo:02d}'
        except ValueError:
            return None, s, ''
    m2 = re.match(r'^(\d{3})(\d{2})(\d{2})$', s)
    if m2:
        roc_y, mo, d = int(m2.group(1)), int(m2.group(2)), int(m2.group(3))
        try:
            dt = datetime.date(roc_y + 1911, mo, d)
            return dt.isoformat(), f'{roc_y}/{mo:02d}/{d:02d}', f'{roc_y}/{mo:02d}'
        except ValueError:
            return None, s, ''
    return None, s, ''


def extract_door_from_address(addr: str):
    """Extract normalized door number (and optional sub-unit 之N / 之一..之十) from Taiwan address."""
    s = normalize_text(addr)
    # Match street number like 316號 or 5號之1
    m_door = re.search(r'(\d+號(?:之\d+)?)', s)
    door = m_door.group(1) if m_door else ''
    # Match floor-level sub-unit in either Arabic (十三樓之2) or Chinese numerals (十樓之六, 七樓之三)
    m_sub = re.search(r'(?:樓|層|F)之(\d+|[一二三四五六七八九十]+)', s)
    sub = ''
    if m_sub:
        raw_sub = m_sub.group(1)
        sub_num = int(raw_sub) if raw_sub.isdigit() else parse_cn_int(raw_sub)
        sub = f'之{sub_num}' if sub_num is not None else f'之{raw_sub}'
    return door, sub


def _find_main_sheet_and_header(sheets: dict):
    """Find the case list sheet and header row index."""
    ordered_names = sorted(
        sheets.keys(),
        key=lambda n: (0 if '案件' in n else 1, n)
    )
    for name in ordered_names:
        rows = sheets[name]
        for idx, row in enumerate(rows[:6]):
            joined = ' '.join(normalize_text(c) for c in row)
            if ('總價' in joined and '單價' in joined) or ('交易日期' in joined and '樓別' in joined):
                title = normalize_text(rows[0][0]) if idx > 0 and rows[0] else ''
                return name, idx, title
    return None, None, ''


def _detect_file_kind(header: list, title: str, filename: str) -> str:
    hdr_set = {normalize_text(h) for h in header}
    if '棟及號' in hdr_set or '建案名稱' in hdr_set or '解約情形' in hdr_set or title.startswith('預售屋'):
        return 'presale'
    if '地段位置或門牌' in hdr_set or '社區簡稱' in hdr_set or title.startswith('買賣案件'):
        return 'sales'
    fname = os.path.basename(filename)
    if '預售' in fname:
        return 'presale'
    return 'sales'


def _index_subsheet(sheets: dict, keyword: str):
    """Group sub-sheet rows by case ID prefix from 序號 (e.g. '1-1' -> '1')."""
    target_rows = None
    for name, rows in sheets.items():
        if keyword in name and len(rows) > 1:
            target_rows = rows
            break
    if not target_rows:
        return {}, []
    hdr = [normalize_text(c) for c in target_rows[0]]
    grouped = defaultdict(list)
    for r in target_rows[1:]:
        if not r or not r[0]:
            continue
        seq = normalize_text(r[0])
        bid = seq.split('-')[0].strip()
        grouped[bid].append(r)
    return grouped, hdr


def _col_idx(header: list, candidates: list, default=None):
    norm_hdr = [normalize_text(h) for h in header]
    for cand in candidates:
        for i, h in enumerate(norm_hdr):
            if cand == h:
                return i
    for cand in candidates:
        for i, h in enumerate(norm_hdr):
            if cand in h:
                return i
    return default


def _extract_presale_units(raw_records: list):
    """Intelligently extract canonical unit label from 棟及號 across all rows in a project."""
    # Check whether trailing digits before 號/樓/F equal the floor number across the dataset
    matches_floor_count = 0
    has_trailing_num_count = 0

    for rec in raw_records:
        raw = normalize_text(rec['raw_unit_str'])
        fl = rec['floor']
        if not raw or fl is None:
            continue
        m = re.search(r'(\d+)\s*(?:樓號|F號|層號|樓|F|層|號)$', raw, re.IGNORECASE)
        if m:
            has_trailing_num_count += 1
            if int(m.group(1)) == fl:
                matches_floor_count += 1

    trailing_is_floor = has_trailing_num_count > 0 and (matches_floor_count / has_trailing_num_count) >= 0.65

    for rec in raw_records:
        raw = normalize_text(rec['raw_unit_str'])
        fl = rec['floor']
        if not raw:
            rec['unit'] = '未知戶別'
            continue

        unit = None
        if trailing_is_floor:
            # Strip trailing floor number like 'D棟13號', 'A棟8樓號', 'A棟2-24F號', 'A1-12F', 'B2 10樓'
            cleaned = re.sub(r'[-_\s]*\d+\s*(?:樓號|F號|層號|樓|F|層|號)$', '', raw, flags=re.IGNORECASE).strip()
            if cleaned:
                unit = cleaned

        if not unit:
            # Pattern: floor first, e.g. '12F-A1', '12樓A2戶'
            m_first = re.match(r'^\d+\s*(?:樓|F|層)[-_\s]*(.+)$', raw, re.IGNORECASE)
            if m_first and m_first.group(1).strip():
                unit = m_first.group(1).strip()

        if not unit:
            # Pattern: building + unit like 'A棟1號', 'A1戶', 'B2'
            m_bldg = re.match(r'^([A-Za-z]+\d*棟(?:\d+號)?|[A-Za-z]+\d*戶?|\d+棟[A-Za-z0-9]+戶?)', raw)
            if m_bldg:
                cand = m_bldg.group(1)
                # If trailing digits in cand equal floor and there's a letter prefix, strip them
                if trailing_is_floor and fl is not None:
                    cand = re.sub(rf'[-_\s]*{fl}(?:樓號|樓|F|號)?$', '', cand)
                unit = cand or raw

        if not unit:
            door, sub = extract_door_from_address(raw)
            if door:
                unit = f'{door}{sub}' if sub else door
            else:
                unit = raw

        rec['unit'] = unit.strip()


def _extract_location_and_name(title: str, fallback_name: str):
    location = ''
    name = fallback_name
    m_loc = re.search(r'(?:預售屋案件|買賣案件)[:：]\s*([^,，]+?)(?:房地|土地|建物|車位)', title)
    if m_loc:
        location = m_loc.group(1).strip()
    m_name = re.search(r'(?:建案名稱|社區名稱)[:：]\s*([^,，\u3000]+?)(?:\s{2,}|資料來源|$)', title)
    if m_name:
        extracted = m_name.group(1).strip()
        if extracted:
            name = extracted
    return location, name


def _parse_single_workbook(sheets: dict, filename: str):
    sheet_name, hdr_idx, title = _find_main_sheet_and_header(sheets)
    if sheet_name is None:
        return None

    rows = sheets[sheet_name]
    header = rows[hdr_idx]
    kind = _detect_file_kind(header, title, filename)
    data_rows = rows[hdr_idx + 1:]

    car_map, car_hdr = _index_subsheet(sheets, '車位')
    bldg_map, bldg_hdr = _index_subsheet(sheets, '建物')

    c_id = _col_idx(header, ['編號'], 0)
    c_addr = _col_idx(header, ['地段位置或門牌', '建物坐落'], 1)
    c_unit = _col_idx(header, ['棟及號'])
    c_name = _col_idx(header, ['建案名稱', '社區簡稱'])
    c_date = _col_idx(header, ['交易日期'])
    c_total = _col_idx(header, ['總價(萬元)', '總價'])
    c_up = _col_idx(header, ['單價(萬元/坪)', '單價'])
    c_area = _col_idx(header, ['總面積(坪)', '總面積'])
    c_main_ratio = _col_idx(header, ['主建物佔比(%)', '主建物佔比'])
    c_type = _col_idx(header, ['型態'])
    c_floor = _col_idx(header, ['樓別/樓高', '樓別'])
    c_target = _col_idx(header, ['交易標的'])
    c_layout = _col_idx(header, ['建物格局', '建物現況格局'])
    c_car_price = _col_idx(header, ['車位總價(萬元)', '車位總價'])
    c_usage = _col_idx(header, ['主要用途'])
    c_cancel = _col_idx(header, ['解約情形'])
    c_note = _col_idx(header, ['備註'])

    # Subsheet column indices
    car_c_type = _col_idx(car_hdr, ['車位類別'], 1)
    car_c_price = _col_idx(car_hdr, ['車位價格'], 2)
    car_c_area = _col_idx(car_hdr, ['車位面積'], 3)
    car_c_floor = _col_idx(car_hdr, ['所在樓層'], 4)

    bldg_c_area = _col_idx(bldg_hdr, ['建物交易面積', '建物移轉面積'], 1)
    bldg_c_comp = _col_idx(bldg_hdr, ['建築完成日期'])
    bldg_c_fl = _col_idx(bldg_hdr, ['建物分層'])

    def get_cell(r, idx):
        if idx is None or idx >= len(r):
            return ''
        return normalize_text(r[idx])

    records = []
    project_name_found = ''
    for idx_row, r in enumerate(data_rows):
        if not any(r):
            continue
        bid = get_cell(r, c_id) or str(idx_row + 1)
        date_iso, date_roc, ym = parse_roc_date(get_cell(r, c_date))
        total_price = parse_number(get_cell(r, c_total))
        unit_price = parse_number(get_cell(r, c_up))
        total_area = parse_number(get_cell(r, c_area))
        if date_iso is None or total_price is None or unit_price is None:
            continue

        floor, total_floors, multi_floor = parse_floor_info(get_cell(r, c_floor))
        main_ratio = parse_number(get_cell(r, c_main_ratio))
        car_price = parse_number(get_cell(r, c_car_price)) or 0.0
        usage = get_cell(r, c_usage)
        layout = get_cell(r, c_layout)
        cancel_note = get_cell(r, c_cancel)
        note = get_cell(r, c_note)
        addr = get_cell(r, c_addr)
        raw_unit = get_cell(r, c_unit) if c_unit is not None else ''
        if not project_name_found and c_name is not None:
            project_name_found = get_cell(r, c_name)

        # Car details
        cars_raw = car_map.get(bid, [])
        car_details = []
        car_area_sum = 0.0
        for cr in cars_raw:
            ct = normalize_text(cr[car_c_type]) if car_c_type is not None and car_c_type < len(cr) else ''
            cp_raw = parse_number(cr[car_c_price]) if car_c_price is not None and car_c_price < len(cr) else None
            cp_wan = round(cp_raw / 10000.0, 2) if cp_raw and cp_raw > 10000 else (cp_raw or 0.0)
            ca = parse_number(cr[car_c_area]) if car_c_area is not None and car_c_area < len(cr) else 0.0
            cf = normalize_text(cr[car_c_floor]) if car_c_floor is not None and car_c_floor < len(cr) else ''
            car_area_sum += ca or 0.0
            car_details.append({
                'type': ct,
                'price': cp_wan,
                'area': round(ca or 0.0, 2),
                'floor': cf
            })

        car_count = len(car_details)
        if car_count == 0 and '車位:' in get_cell(r, _col_idx(header, ['交易筆棟數'])):
            m_cc = re.search(r'車位[:：]\s*(\d+)', get_cell(r, _col_idx(header, ['交易筆棟數'])))
            if m_cc:
                car_count = int(m_cc.group(1))

        house_area = round(total_area - car_area_sum, 2) if total_area is not None else None
        house_price = round(total_price - car_price, 2)
        calc_up = round(house_price / house_area, 2) if house_area and house_area > 0 else unit_price
        car_unsplit = bool(car_count > 0 and car_price == 0)

        # Building details (private area & completion date)
        bldgs_raw = bldg_map.get(bid, [])
        bldg_private_area = None
        completion_date = ''
        for br in bldgs_raw:
            b_area = parse_number(br[bldg_c_area]) if bldg_c_area is not None and bldg_c_area < len(br) else None
            b_fl = normalize_text(br[bldg_c_fl]) if bldg_c_fl is not None and bldg_c_fl < len(br) else ''
            if bldg_c_comp is not None and bldg_c_comp < len(br) and not completion_date:
                completion_date = normalize_text(br[bldg_c_comp])
            if b_fl and b_area is not None:
                bldg_private_area = round((bldg_private_area or 0.0) + b_area, 2)

        public_ratio = None
        if house_area and house_area > 0 and bldg_private_area and bldg_private_area <= house_area:
            public_ratio = round((1.0 - bldg_private_area / house_area) * 100.0, 2)

        main_area = round(house_area * main_ratio / 100.0, 2) if house_area and main_ratio else None

        door, sub_unit = extract_door_from_address(addr) if kind == 'sales' else ('', '')
        non_residential = bool(
            usage and not any(k in usage for k in ('住家', '住宅', '集合'))
        )
        is_presale_handover = ('預售屋' in note) if kind == 'sales' else False
        is_related_party = any(
            k in note for k in ('親友', '員工', '共有人', '關係人', '二親等', '三親等', '特殊關係', '受債權債務影響', '急買急賣')
        )

        records.append({
            'id': f'{kind}_{os.path.basename(filename)}_{bid}',
            'source': kind,
            'source_file': os.path.basename(filename),
            'case_no': bid,
            'address': addr,
            'raw_unit_str': raw_unit if kind == 'presale' else addr,
            'unit': '',
            'door': door,
            'door_sub': sub_unit,
            'floor': floor,
            'total_floors': total_floors,
            'floor_raw': get_cell(r, c_floor),
            'multi_floor': multi_floor,
            'date': date_iso,
            'date_roc': date_roc,
            'ym': ym,
            'total_price': round(total_price, 2),
            'unit_price': round(unit_price, 2),
            'calc_unit_price': calc_up,
            'house_price': house_price,
            'total_area': round(total_area, 2) if total_area is not None else None,
            'car_area': round(car_area_sum, 2),
            'house_area': house_area,
            'main_ratio': main_ratio,
            'main_area': main_area,
            'bldg_private_area': bldg_private_area,
            'public_ratio': public_ratio,
            'car_price': round(car_price, 2),
            'car_count': car_count,
            'car_details': car_details,
            'car_unsplit': car_unsplit,
            'layout': layout,
            'building_type': get_cell(r, c_type),
            'target': get_cell(r, c_target),
            'usage': usage,
            'non_residential': non_residential,
            'cancelled': bool(cancel_note),
            'cancel_note': cancel_note,
            'rough_shell': '毛胚' in note,
            'is_presale_handover': is_presale_handover,
            'is_related_party': is_related_party,
            'note': note,
            'completion_date': completion_date,
        })

    location, parsed_name = _extract_location_and_name(title, project_name_found)
    return {
        'kind': kind,
        'title': title,
        'location': location,
        'project_name': parsed_name,
        'records': records,
    }


def _detect_luxury_caps(records: list, location: str):
    """Auto-detect units hitting Taiwan Central Bank luxury mortgage caps (4000/6000/7000萬)."""
    if '臺北市' in location or '台北市' in location:
        thresholds = [7000, 6000, 4000]
    elif '新北市' in location:
        thresholds = [6000, 7000, 4000]
    else:
        thresholds = [4000, 6000, 7000]

    by_unit = defaultdict(list)
    for r in records:
        if not r['cancelled'] and not r['non_residential'] and r['floor'] is not None:
            by_unit[r['unit']].append(r)

    detected_threshold = None
    for unit, u_recs in by_unit.items():
        for th in thresholds:
            # Check transactions clustered tightly right under threshold (within 25萬 below threshold)
            near = [r for r in u_recs if (th - 25) <= r['total_price'] <= th]
            if len(near) >= 4:
                floors = {r['floor'] for r in near}
                if len(floors) >= 4:
                    detected_threshold = th
                    for r in near:
                        r['near_luxury_cap'] = True
                        r['luxury_cap_threshold'] = th
                    break

    for r in records:
        r.setdefault('near_luxury_cap', False)
        r.setdefault('luxury_cap_threshold', None)
    return detected_threshold


def _natural_unit_sort_key(unit_label: str):
    parts = re.split(r'(\d+)', unit_label)
    return [int(p) if p.isdigit() else p for p in parts]


def _build_representative_address(merged_records: list, sales_recs: list, location: str, project_name: str) -> str:
    """Build a clean building-level street address (without floor/sub-unit) for geocoding."""
    candidates = []
    for r in (sales_recs or merged_records):
        if r.get('non_residential'):
            continue
        addr = normalize_text(r.get('door_address') or r.get('address') or '')
        if not addr or '地號' in addr:
            continue
        # Strip floor & sub-unit suffix: '中山區植福路286巷36號十六樓之二' -> '中山區植福路286巷36號'
        m = re.match(r'^(.+?\d+號)', addr)
        if m:
            candidates.append(m.group(1))
    if candidates:
        base = Counter(candidates).most_common(1)[0][0]
        # Prepend county/city if location has one (e.g. 臺北市中山區 + 中山區... -> 臺北市中山區...)
        if location:
            m_city = re.match(r'^(.{2}[縣市])', location)
            if m_city and not base.startswith(m_city.group(1)):
                base = m_city.group(1) + base
        return base
    return f'{location}{project_name}'.strip()


def _merge_project_datasets(project_name: str, parsed_files: list, source_files: list):
    presale_recs = []
    sales_recs = []
    location = ''
    inferred_name = ''

    for pf in parsed_files:
        if not pf:
            continue
        if pf['location'] and not location:
            location = pf['location']
        if pf['project_name'] and not inferred_name:
            inferred_name = pf['project_name']
        if pf['kind'] == 'presale':
            presale_recs.extend(pf['records'])
        else:
            sales_recs.extend(pf['records'])

    # Deduplicate within presale & sales in case user put overlapping batch exports
    def dedup(recs):
        seen = set()
        out = []
        for r in recs:
            key = (r['raw_unit_str'], r['floor'], r['date'], r['total_price'], r['unit_price'], r['cancel_note'])
            if key not in seen:
                seen.add(key)
                out.append(r)
        return out

    presale_recs = dedup(presale_recs)
    sales_recs = dedup(sales_recs)

    # Extract canonical unit labels for presale
    if presale_recs:
        _extract_presale_units(presale_recs)

    # Extract door-based unit labels for sales
    if sales_recs:
        unique_doors = {r['door'] for r in sales_recs if r['door']}
        has_subs = any(r['door_sub'] for r in sales_recs)
        for r in sales_recs:
            if r['door'] and r['door_sub']:
                r['sales_unit_label'] = r['door_sub'] if len(unique_doors) == 1 else f"{r['door']}{r['door_sub']}"
            elif r['door']:
                r['sales_unit_label'] = r['door']
            else:
                r['sales_unit_label'] = '未知戶別'
            r['unit'] = r['sales_unit_label']

    # Infer door <-> presale unit mapping when BOTH exist
    door_to_unit = {}
    unit_to_door = {}
    matched_handover_count = 0
    resale_count = 0

    if presale_recs and sales_recs:
        active_p = [r for r in presale_recs if not r['cancelled']]
        p_by_dft = defaultdict(list)
        p_by_dfh = defaultdict(list)
        for pr in active_p:
            p_by_dft[(pr['date'], pr['floor'], pr['total_price'])].append(pr['unit'])
            p_by_dfh[(pr['date'], pr['floor'], pr['house_price'])].append(pr['unit'])

        votes = defaultdict(Counter)
        for sr in sales_recs:
            sk = sr['sales_unit_label']
            if not sk or sk == '未知戶別':
                continue
            cands = p_by_dft.get((sr['date'], sr['floor'], sr['total_price']), [])
            if len(cands) == 1:
                votes[sk][cands[0]] += 2
            else:
                cands2 = p_by_dfh.get((sr['date'], sr['floor'], sr['house_price']), [])
                if len(cands2) == 1:
                    votes[sk][cands2[0]] += 1

        # Assign 1-to-1 greedily by strongest vote count
        pairs = []
        for sk, counter in votes.items():
            for u, cnt in counter.items():
                pairs.append((cnt, sk, u))
        pairs.sort(reverse=True)
        used_doors = set()
        used_units = set()
        for cnt, sk, u in pairs:
            if sk not in used_doors and u not in used_units:
                door_to_unit[sk] = u
                unit_to_door[u] = sk
                used_doors.add(sk)
                used_units.add(u)

        # Apply door_to_unit to sales records & link handover records to presale
        p_by_ufd = {}
        p_by_uf = defaultdict(list)
        for pr in active_p:
            pr['door'] = unit_to_door.get(pr['unit'], '')
            pr['record_type'] = 'presale'
            p_by_ufd[(pr['unit'], pr['floor'], pr['date'])] = pr
            p_by_uf[(pr['unit'], pr['floor'])].append(pr)
        for pr in presale_recs:
            if pr['cancelled']:
                pr['door'] = unit_to_door.get(pr['unit'], '')
                pr['record_type'] = 'presale_cancelled'

        unmatched_sales = []
        matched_presale_ids = set()
        for sr in sales_recs:
            mapped_u = door_to_unit.get(sr['sales_unit_label'])
            if mapped_u:
                sr['unit'] = mapped_u
            match = p_by_ufd.get((sr['unit'], sr['floor'], sr['date']))
            if not match and sr['is_presale_handover']:
                # Allow small date offset (<= 14 days) between presale contract & handover filing
                cands = p_by_uf.get((sr['unit'], sr['floor']), [])
                sr_dt = datetime.date.fromisoformat(sr['date'])
                for cand in cands:
                    if cand['id'] in matched_presale_ids:
                        continue
                    pr_dt = datetime.date.fromisoformat(cand['date'])
                    if abs((sr_dt - pr_dt).days) <= 14 and (
                        abs(sr['total_price'] - cand['total_price']) <= 10
                        or abs(sr['house_price'] - cand['house_price']) <= 10
                    ):
                        match = cand
                        break
            if match:
                matched_presale_ids.add(match['id'])
                matched_handover_count += 1
                sr['record_type'] = 'presale_handover'
                area_diff = round((sr['total_area'] or 0) - (match['total_area'] or 0), 2)
                house_area_diff = round((sr['house_area'] or 0) - (match['house_area'] or 0), 2)
                up_diff = round(sr['unit_price'] - match['unit_price'], 2)
                extra_car = sr['car_count'] > match['car_count']
                match['handover'] = {
                    'date': sr['date'],
                    'date_roc': sr['date_roc'],
                    'total_price': sr['total_price'],
                    'unit_price': sr['unit_price'],
                    'total_area': sr['total_area'],
                    'house_area': sr['house_area'],
                    'car_area': sr['car_area'],
                    'car_price': sr['car_price'],
                    'car_count': sr['car_count'],
                    'car_details': sr['car_details'],
                    'main_ratio': sr['main_ratio'],
                    'bldg_private_area': sr['bldg_private_area'],
                    'public_ratio': sr['public_ratio'],
                    'area_diff': area_diff,
                    'house_area_diff': house_area_diff,
                    'unit_price_diff': up_diff,
                    'extra_car_added': extra_car,
                    'door': sr['door'],
                    'address': sr['address'],
                    'completion_date': sr['completion_date'],
                }
                if not match['layout'] and sr['layout']:
                    match['layout'] = sr['layout']
                if not match['completion_date'] and sr['completion_date']:
                    match['completion_date'] = sr['completion_date']
                if sr['address']:
                    match['door_address'] = sr['address']
            else:
                # Check if this is a later resale of an existing unit+floor!
                priors = [p for p in p_by_uf.get((sr['unit'], sr['floor']), []) if p['date'] < sr['date']]
                if priors:
                    prior = sorted(priors, key=lambda x: x['date'])[-1]
                    sr['record_type'] = 'resale'
                    resale_count += 1
                    sr['prior_tx'] = {
                        'date': prior['date'],
                        'date_roc': prior['date_roc'],
                        'total_price': prior['total_price'],
                        'unit_price': prior['unit_price'],
                        'car_price': prior['car_price'],
                        'car_area': prior['car_area'],
                        'car_count': prior['car_count'],
                        'price_gain': round(sr['total_price'] - prior['total_price'], 2),
                        'unit_price_gain': round(sr['unit_price'] - prior['unit_price'], 2),
                        'pct_gain': round((sr['unit_price'] / prior['unit_price'] - 1) * 100, 2) if prior['unit_price'] else None,
                    }
                    # Backfill missing car area / original car price on unsplit resales from same unit's presale
                    if sr['car_unsplit']:
                        if prior['car_price'] > 0 and (prior['car_count'] == sr['car_count'] or sr['car_count'] == 0):
                            sr['prior_car_price'] = prior['car_price']
                        if sr['car_area'] == 0 and prior['car_area'] > 0 and (prior['car_count'] == sr['car_count'] or sr['car_count'] == 0):
                            sr['inferred_car_area'] = prior['car_area']
                            if sr['total_area']:
                                sr['house_area'] = round(sr['total_area'] - prior['car_area'], 2)
                else:
                    sr['record_type'] = 'presale_handover' if sr['is_presale_handover'] else 'existing_sale'
                unmatched_sales.append(sr)

        merged_records = list(presale_recs) + unmatched_sales
    elif presale_recs:
        for pr in presale_recs:
            pr['record_type'] = 'presale_cancelled' if pr['cancelled'] else 'presale'
        merged_records = list(presale_recs)
    else:
        # Existing community (only 買賣紀錄): detect repeat resales on same (unit, floor)
        by_uf = defaultdict(list)
        for sr in sorted(sales_recs, key=lambda x: x['date']):
            key = (sr['unit'], sr['floor'])
            if by_uf[key]:
                prior = by_uf[key][-1]
                sr['record_type'] = 'resale'
                resale_count += 1
                sr['prior_tx'] = {
                    'date': prior['date'],
                    'date_roc': prior['date_roc'],
                    'total_price': prior['total_price'],
                    'unit_price': prior['unit_price'],
                    'price_gain': round(sr['total_price'] - prior['total_price'], 2),
                    'unit_price_gain': round(sr['unit_price'] - prior['unit_price'], 2),
                    'pct_gain': round((sr['unit_price'] / prior['unit_price'] - 1) * 100, 2) if prior['unit_price'] else None,
                }
            else:
                sr['record_type'] = 'presale_handover' if sr['is_presale_handover'] else 'existing_sale'
            by_uf[key].append(sr)
        merged_records = list(sales_recs)

    # Detect luxury caps on both merged and sales views
    cap_threshold = _detect_luxury_caps(merged_records, location)
    if sales_recs:
        _detect_luxury_caps(sales_recs, location)

    # Sort chronologically
    merged_records.sort(key=lambda x: (x['date'], _natural_unit_sort_key(x['unit']), x['floor'] or 0))
    sales_recs.sort(key=lambda x: (x['date'], _natural_unit_sort_key(x['unit']), x['floor'] or 0))

    # Build unit summaries
    active_merged = [r for r in merged_records if not r['cancelled']]
    by_unit = defaultdict(list)
    for r in active_merged:
        by_unit[r['unit']].append(r)

    units_meta = []
    for u in sorted(by_unit.keys(), key=_natural_unit_sort_key):
        urs = by_unit[u]
        fls = [r['floor'] for r in urs if r['floor'] is not None]
        has_ = [r['house_area'] for r in urs if r['house_area']]
        mrs = [r['main_ratio'] for r in urs if r['main_ratio']]
        ups = [r['unit_price'] for r in urs if r['unit_price']]
        tps = [r['total_price'] for r in urs if r['total_price']]
        units_meta.append({
            'unit': u,
            'door': unit_to_door.get(u, urs[0]['door'] if urs else ''),
            'count': len(urs),
            'floors_min': min(fls) if fls else None,
            'floors_max': max(fls) if fls else None,
            'avg_house_area': round(sum(has_) / len(has_), 2) if has_ else None,
            'avg_main_ratio': round(sum(mrs) / len(mrs), 2) if mrs else None,
            'avg_unit_price': round(sum(ups) / len(ups), 2) if ups else None,
            'min_total_price': round(min(tps), 1) if tps else None,
            'max_total_price': round(max(tps), 1) if tps else None,
            'cap_count': sum(1 for r in urs if r.get('near_luxury_cap')),
            'rough_count': sum(1 for r in urs if r.get('rough_shell')),
            'commercial_only': all(r.get('non_residential') for r in urs),
        })

    all_floors = [r['floor'] for r in active_merged if r['floor'] is not None]
    all_tot_floors = [r['total_floors'] for r in active_merged if r['total_floors'] is not None]
    all_dates = [r['date'] for r in active_merged if r['date']]
    completion_dates = [r['completion_date'] for r in merged_records if r.get('completion_date')]

    # Median parking spot price across known split-car records
    spot_prices = []
    for r in active_merged:
        if r['car_count'] > 0 and r['car_price'] > 0:
            spot_prices.append(r['car_price'] / r['car_count'])
    spot_prices.sort()
    median_car_spot = round(spot_prices[len(spot_prices) // 2], 1) if spot_prices else 0.0

    rep_address = _build_representative_address(merged_records, sales_recs, location, project_name or inferred_name)

    return {
        'id': project_name,
        'name': project_name or inferred_name or '未命名建案',
        'official_name': inferred_name or project_name,
        'location': location,
        'representative_address': rep_address,
        'coords': None,
        'completion_date': Counter(completion_dates).most_common(1)[0][0] if completion_dates else '',
        'source_files': sorted(source_files),
        'has_presale': bool(presale_recs),
        'has_sales': bool(sales_recs),
        'door_to_unit': door_to_unit,
        'unit_to_door': unit_to_door,
        'units': units_meta,
        'floors_min': min(all_floors) if all_floors else 1,
        'floors_max': max(all_floors) if all_floors else 1,
        'total_floors': max(all_tot_floors) if all_tot_floors else (max(all_floors) if all_floors else 1),
        'date_min': min(all_dates) if all_dates else '',
        'date_max': max(all_dates) if all_dates else '',
        'records': merged_records,
        'sales_records': sales_recs,
        'stats': {
            'total_merged': len(merged_records),
            'active_count': len(active_merged),
            'presale_count': len(presale_recs),
            'sales_count': len(sales_recs),
            'matched_handover_count': matched_handover_count,
            'resale_count': resale_count,
            'cancelled_count': sum(1 for r in merged_records if r['cancelled']),
            'rough_shell_count': sum(1 for r in active_merged if r['rough_shell']),
            'luxury_cap_count': sum(1 for r in active_merged if r.get('near_luxury_cap')),
            'luxury_cap_threshold': cap_threshold,
            'non_residential_count': sum(1 for r in active_merged if r['non_residential']),
            'related_party_count': sum(1 for r in active_merged if r.get('is_related_party')),
            'car_unsplit_count': sum(1 for r in active_merged if r['car_unsplit']),
            'median_car_spot_price': median_car_spot,
        }
    }


def parse_project_folder(folder_path: str, project_name: str = None):
    """Scan a single project folder for all .xls/.xlsx/.csv files and parse into ProjectData."""
    name = project_name or os.path.basename(os.path.abspath(folder_path))
    parsed_files = []
    source_files = []

    for entry in sorted(os.listdir(folder_path)):
        if entry.startswith('.') or entry.startswith('~$'):
            continue
        ext = os.path.splitext(entry)[1].lower()
        if ext not in SUPPORTED_EXTS:
            continue
        fpath = os.path.join(folder_path, entry)
        if not os.path.isfile(fpath):
            continue
        try:
            sheets = read_spreadsheet_file(fpath)
            parsed = _parse_single_workbook(sheets, entry)
            if parsed and parsed['records']:
                parsed_files.append(parsed)
                source_files.append(entry)
        except Exception as e:
            print(f'[WARN] Failed to parse {fpath}: {e}')

    if not parsed_files:
        return None
    return _merge_project_datasets(name, parsed_files, source_files)


def parse_uploaded_files(project_name: str, files_dict: dict):
    """Parse in-memory uploaded files: {filename: bytes} -> ProjectData."""
    parsed_files = []
    source_files = []
    for fname, raw_bytes in files_dict.items():
        sheets = read_spreadsheet_bytes(raw_bytes, filename=fname)
        parsed = _parse_single_workbook(sheets, fname)
        if parsed and parsed['records']:
            parsed_files.append(parsed)
            source_files.append(fname)
    if not parsed_files:
        return None
    return _merge_project_datasets(project_name, parsed_files, source_files)


def _load_locations_file(path: str) -> dict:
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, 'r', encoding='utf-8') as f:
            raw = json.load(f)
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


def scan_workspace(root_dir: str, include_private: bool = True):
    """Scan data/ (public) and optionally private_data/ (local-only) for MOI spreadsheets."""
    projects = []
    seen_ids = set()

    public_locs = _load_locations_file(os.path.join(root_dir, 'data', 'locations.json'))
    private_locs = _load_locations_file(os.path.join(root_dir, 'private_data', 'locations.json')) if include_private else {}

    def lookup_coords(proj: dict, is_private: bool):
        loc_map = private_locs if is_private else public_locs
        entry = loc_map.get(proj['id']) or loc_map.get(proj['name']) or loc_map.get(proj.get('official_name', ''))
        if not entry and is_private:
            entry = public_locs.get(proj['id']) or public_locs.get(proj['name'])
        if isinstance(entry, dict) and entry.get('lat') is not None and entry.get('lng') is not None:
            return {'lat': float(entry['lat']), 'lng': float(entry['lng'])}
        return None

    def scan_dir(base_dir: str, is_private: bool, ignored: set):
        if not os.path.isdir(base_dir):
            return
        for entry in sorted(os.listdir(base_dir)):
            if entry.startswith('.') or entry in ignored or entry in seen_ids:
                continue
            full = os.path.join(base_dir, entry)
            if not os.path.isdir(full):
                continue
            proj = parse_project_folder(full, project_name=entry)
            if proj:
                proj['is_private'] = is_private
                proj['coords'] = lookup_coords(proj, is_private)
                projects.append(proj)
                seen_ids.add(proj['id'])

    # 1. Public projects: <root_dir>/data/<建案名稱>/
    scan_dir(os.path.join(root_dir, 'data'), is_private=False, ignored=set())

    # 2. Private local-only projects: <root_dir>/private_data/<建案名稱>/
    if include_private:
        scan_dir(os.path.join(root_dir, 'private_data'), is_private=True, ignored=set())
        # Fallback for any legacy folders placed directly at root
        scan_dir(root_dir, is_private=False, ignored=IGNORED_DIRS)

    return {
        'generated_at': datetime.datetime.now().isoformat(timespec='seconds'),
        'projects': projects,
    }
