"""Zero-dependency reader for .xls (OLE2 BIFF8 or HTML table), .xlsx, and .csv files."""

import csv
import html.parser
import io
import os
import re
import struct
import xml.etree.ElementTree as ET
import zipfile


OLE2_MAGIC = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'
ZIP_MAGIC = b'PK\x03\x04'


def _read_ole2_stream(data: bytes, stream_names=('Workbook', 'Book')) -> bytes:
    if data[:8] != OLE2_MAGIC:
        raise ValueError('Not an OLE2 Compound File')

    sector_shift = struct.unpack_from('<H', data, 30)[0]
    mini_sector_shift = struct.unpack_from('<H', data, 32)[0]
    sector_size = 1 << sector_shift
    mini_sector_size = 1 << mini_sector_shift

    num_fat_sectors = struct.unpack_from('<I', data, 44)[0]
    first_dir_sector = struct.unpack_from('<I', data, 48)[0]
    mini_cutoff = struct.unpack_from('<I', data, 56)[0]
    first_mini_fat_sector = struct.unpack_from('<I', data, 60)[0]
    first_difat_sector = struct.unpack_from('<I', data, 68)[0]
    num_difat_sectors = struct.unpack_from('<I', data, 72)[0]

    def get_sector(sec_id: int) -> bytes:
        offset = (sec_id + 1) * sector_size
        return data[offset:offset + sector_size]

    difat = list(struct.unpack_from('<109I', data, 76))
    cur_difat = first_difat_sector
    for _ in range(num_difat_sectors):
        if cur_difat >= 0xFFFFFFFA:
            break
        sec = get_sector(cur_difat)
        if len(sec) < sector_size:
            break
        entries = struct.unpack_from(f'<{sector_size // 4}I', sec, 0)
        difat.extend(entries[:-1])
        cur_difat = entries[-1]

    fat = []
    for sec_id in difat[:num_fat_sectors]:
        if sec_id >= 0xFFFFFFFA:
            continue
        sec = get_sector(sec_id)
        if len(sec) < sector_size:
            continue
        fat.extend(struct.unpack_from(f'<{sector_size // 4}I', sec, 0))

    def read_chain(start_sec: int) -> bytes:
        out = bytearray()
        cur = start_sec
        visited = set()
        while cur < 0xFFFFFFFA and cur not in visited and cur < len(fat):
            visited.add(cur)
            out.extend(get_sector(cur))
            cur = fat[cur]
        return bytes(out)

    dir_data = read_chain(first_dir_sector)
    entries = []
    for i in range(0, len(dir_data), 128):
        entry = dir_data[i:i + 128]
        if len(entry) < 128:
            break
        name_len = struct.unpack_from('<H', entry, 64)[0]
        if name_len < 2 or name_len > 64:
            continue
        name = entry[:name_len - 2].decode('utf-16-le', errors='replace')
        obj_type = entry[66]
        start_sec = struct.unpack_from('<I', entry, 116)[0]
        size = struct.unpack_from('<I', entry, 120)[0]
        entries.append((name, obj_type, start_sec, size))

    root = next((e for e in entries if e[1] == 5), None)
    lower_targets = {n.lower() for n in stream_names}
    target = next((e for e in entries if e[0].lower() in lower_targets), None)
    if not target:
        raise ValueError(f'Workbook stream not found; streams={ [e[0] for e in entries] }')

    _, _, start_sec, size = target
    if size < mini_cutoff and root and first_mini_fat_sector < 0xFFFFFFFA:
        mini_fat_data = read_chain(first_mini_fat_sector)
        mini_fat = struct.unpack_from(f'<{len(mini_fat_data) // 4}I', mini_fat_data, 0)
        mini_stream = read_chain(root[2])[:root[3]]
        out = bytearray()
        cur = start_sec
        visited = set()
        while cur < 0xFFFFFFFA and cur not in visited and cur < len(mini_fat):
            visited.add(cur)
            off = cur * mini_sector_size
            out.extend(mini_stream[off:off + mini_sector_size])
            cur = mini_fat[cur]
        return bytes(out[:size])
    return read_chain(start_sec)[:size]


def _parse_rk(rk: int):
    is_div100 = rk & 1
    is_int = rk & 2
    if is_int:
        val = struct.unpack('<i', struct.pack('<I', rk))[0] >> 2
    else:
        raw = struct.pack('<II', 0, rk & 0xFFFFFFFC)
        val = struct.unpack('<d', raw)[0]
    if is_div100:
        val /= 100.0
    if isinstance(val, float) and val.is_integer():
        return int(val)
    return val


def _parse_biff8(wb: bytes) -> dict:
    records = []
    pos = 0
    wb_len = len(wb)
    while pos + 4 <= wb_len:
        rec_id, rec_len = struct.unpack_from('<HH', wb, pos)
        pos += 4
        rec_data = wb[pos:pos + rec_len]
        pos += rec_len
        records.append((rec_id, rec_data))

    sst = []
    sheets = []

    i = 0
    while i < len(records):
        rec_id, rec_data = records[i]
        if rec_id == 0x0085 and len(rec_data) >= 8:  # BOUNDSHEET
            bof_pos = struct.unpack_from('<I', rec_data, 0)[0]
            name_len = rec_data[6]
            flags = rec_data[7]
            if flags & 1:
                name = rec_data[8:8 + name_len * 2].decode('utf-16-le', errors='replace')
            else:
                name = rec_data[8:8 + name_len].decode('latin1', errors='replace')
            sheets.append((name, bof_pos))
        elif rec_id == 0x00FC and len(rec_data) >= 8:  # SST
            chunks = [rec_data]
            while i + 1 < len(records) and records[i + 1][0] == 0x003C:
                i += 1
                chunks.append(records[i][1])

            _, unique_strings = struct.unpack_from('<II', chunks[0], 0)
            chunk_idx = 0
            offset = 8

            def advance_if_needed():
                nonlocal chunk_idx, offset
                while chunk_idx < len(chunks) and offset >= len(chunks[chunk_idx]):
                    chunk_idx += 1
                    offset = 0

            def read_raw(n: int) -> bytes:
                nonlocal chunk_idx, offset
                out = bytearray()
                left = n
                while left > 0 and chunk_idx < len(chunks):
                    advance_if_needed()
                    if chunk_idx >= len(chunks):
                        break
                    avail = len(chunks[chunk_idx]) - offset
                    take = min(left, avail)
                    out.extend(chunks[chunk_idx][offset:offset + take])
                    offset += take
                    left -= take
                return bytes(out)

            for _ in range(unique_strings):
                advance_if_needed()
                if chunk_idx >= len(chunks):
                    break
                hdr = read_raw(3)
                if len(hdr) < 3:
                    break
                char_count = struct.unpack_from('<H', hdr, 0)[0]
                flags = hdr[2]
                is_utf16 = bool(flags & 0x01)
                has_ext = bool(flags & 0x04)
                has_rich = bool(flags & 0x08)
                rich_runs = struct.unpack('<H', read_raw(2))[0] if has_rich else 0
                ext_len = struct.unpack('<I', read_raw(4))[0] if has_ext else 0

                chars_left = char_count
                parts = []
                while chars_left > 0 and chunk_idx < len(chunks):
                    if offset >= len(chunks[chunk_idx]):
                        chunk_idx += 1
                        if chunk_idx >= len(chunks):
                            break
                        cont_flags = chunks[chunk_idx][0]
                        is_utf16 = bool(cont_flags & 0x01)
                        offset = 1
                    avail_bytes = len(chunks[chunk_idx]) - offset
                    bpc = 2 if is_utf16 else 1
                    avail_chars = avail_bytes // bpc
                    if avail_chars == 0:
                        chunk_idx += 1
                        if chunk_idx >= len(chunks):
                            break
                        cont_flags = chunks[chunk_idx][0]
                        is_utf16 = bool(cont_flags & 0x01)
                        offset = 1
                        continue
                    take = min(chars_left, avail_chars)
                    raw = chunks[chunk_idx][offset:offset + take * bpc]
                    offset += take * bpc
                    parts.append(raw.decode('utf-16-le' if is_utf16 else 'latin1', errors='replace'))
                    chars_left -= take

                sst.append(''.join(parts))

                skip = rich_runs * 4 + ext_len
                if skip > 0:
                    read_raw(skip)
        i += 1

    result = {}
    for sheet_name, bof_pos in sheets:
        cells = {}
        pos = bof_pos
        last_formula_cell = None
        while pos + 4 <= wb_len:
            rec_id, rec_len = struct.unpack_from('<HH', wb, pos)
            pos += 4
            rec_data = wb[pos:pos + rec_len]
            pos += rec_len
            if rec_id == 0x000A:  # EOF
                break
            elif rec_id == 0x00FD and len(rec_data) >= 10:  # LABELSST
                r, c, _, sst_idx = struct.unpack_from('<HHHI', rec_data, 0)
                cells[(r, c)] = sst[sst_idx] if sst_idx < len(sst) else ''
            elif rec_id == 0x0204 and len(rec_data) >= 9:  # LABEL
                r, c, _, slen = struct.unpack_from('<HHHH', rec_data, 0)
                flags = rec_data[8]
                if flags & 1:
                    cells[(r, c)] = rec_data[9:9 + slen * 2].decode('utf-16-le', errors='replace')
                else:
                    cells[(r, c)] = rec_data[9:9 + slen].decode('latin1', errors='replace')
            elif rec_id == 0x0203 and len(rec_data) >= 14:  # NUMBER
                r, c, _, val = struct.unpack_from('<HHHd', rec_data, 0)
                cells[(r, c)] = int(val) if val.is_integer() else val
            elif rec_id == 0x027E and len(rec_data) >= 10:  # RK
                r, c, _, rk = struct.unpack_from('<HHHI', rec_data, 0)
                cells[(r, c)] = _parse_rk(rk)
            elif rec_id == 0x00BD and len(rec_data) >= 6:  # MULRK
                r, c_first = struct.unpack_from('<HH', rec_data, 0)
                c_last = struct.unpack_from('<H', rec_data, len(rec_data) - 2)[0]
                for idx in range(c_last - c_first + 1):
                    off = 4 + idx * 6
                    if off + 6 <= len(rec_data):
                        _, rk = struct.unpack_from('<HI', rec_data, off)
                        cells[(r, c_first + idx)] = _parse_rk(rk)
            elif rec_id == 0x0006 and len(rec_data) >= 14:  # FORMULA
                r, c = struct.unpack_from('<HH', rec_data, 0)
                val_bytes = rec_data[6:14]
                if val_bytes[6] == 0xFF and val_bytes[7] == 0xFF:
                    if val_bytes[0] == 0:
                        last_formula_cell = (r, c)
                else:
                    val = struct.unpack('<d', val_bytes)[0]
                    cells[(r, c)] = int(val) if val.is_integer() else val
            elif rec_id == 0x0207 and last_formula_cell and len(rec_data) >= 3:  # STRING
                slen = struct.unpack_from('<H', rec_data, 0)[0]
                flags = rec_data[2]
                if flags & 1:
                    cells[last_formula_cell] = rec_data[3:3 + slen * 2].decode('utf-16-le', errors='replace')
                else:
                    cells[last_formula_cell] = rec_data[3:3 + slen].decode('latin1', errors='replace')
                last_formula_cell = None

        if not cells:
            result[sheet_name] = []
            continue
        max_r = max(r for r, _ in cells)
        max_c = max(c for _, c in cells)
        rows = []
        for r in range(max_r + 1):
            rows.append([str(cells.get((r, c), '')).strip() if cells.get((r, c), '') != '' else '' for c in range(max_c + 1)])
        result[sheet_name] = rows
    return result


def _col_letters_to_index(col: str) -> int:
    idx = 0
    for ch in col.upper():
        idx = idx * 26 + (ord(ch) - ord('A') + 1)
    return idx - 1


def _parse_xlsx(data: bytes) -> dict:
    zf = zipfile.ZipFile(io.BytesIO(data))
    ns = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}

    shared_strings = []
    if 'xl/sharedStrings.xml' in zf.namelist():
        root = ET.fromstring(zf.read('xl/sharedStrings.xml'))
        for si in root.findall('m:si', ns):
            texts = [t.text or '' for t in si.iter('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t')]
            shared_strings.append(''.join(texts))

    wb_root = ET.fromstring(zf.read('xl/workbook.xml'))
    rels_root = ET.fromstring(zf.read('xl/_rels/workbook.xml.rels'))
    rel_map = {}
    for rel in rels_root:
        rel_map[rel.attrib.get('Id')] = rel.attrib.get('Target', '')

    result = {}
    for sheet in wb_root.findall('.//m:sheet', ns):
        name = sheet.attrib.get('name', 'Sheet')
        rid = sheet.attrib.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
        target = rel_map.get(rid, '').lstrip('/')
        if not target.startswith('xl/'):
            target = 'xl/' + target
        if target not in zf.namelist():
            continue

        sroot = ET.fromstring(zf.read(target))
        rows_dict = {}
        max_c = 0
        for row_el in sroot.findall('.//m:sheetData/m:row', ns):
            r_idx = int(row_el.attrib.get('r', len(rows_dict) + 1)) - 1
            row_cells = {}
            for c_el in row_el.findall('m:c', ns):
                ref = c_el.attrib.get('r', '')
                m = re.match(r'^([A-Za-z]+)', ref)
                c_idx = _col_letters_to_index(m.group(1)) if m else len(row_cells)
                c_type = c_el.attrib.get('t', '')
                v_el = c_el.find('m:v', ns)
                is_el = c_el.find('m:is', ns)
                val = ''
                if c_type == 's' and v_el is not None and v_el.text is not None:
                    s_i = int(v_el.text)
                    val = shared_strings[s_i] if s_i < len(shared_strings) else ''
                elif c_type == 'inlineStr' and is_el is not None:
                    val = ''.join(t.text or '' for t in is_el.iter('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t'))
                elif v_el is not None and v_el.text is not None:
                    val = v_el.text
                row_cells[c_idx] = val.strip()
                if c_idx > max_c:
                    max_c = c_idx
            rows_dict[r_idx] = row_cells

        if not rows_dict:
            result[name] = []
            continue
        max_r = max(rows_dict.keys())
        rows = []
        for r in range(max_r + 1):
            rc = rows_dict.get(r, {})
            rows.append([rc.get(c, '') for c in range(max_c + 1)])
        result[name] = rows
    return result


class _HTMLTableParser(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables = []
        self._in_table = False
        self._in_row = False
        self._in_cell = False
        self._cur_table = []
        self._cur_row = []
        self._cur_cell = []

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t == 'table':
            self._in_table = True
            self._cur_table = []
        elif t == 'tr' and self._in_table:
            self._in_row = True
            self._cur_row = []
        elif t in ('td', 'th') and self._in_row:
            self._in_cell = True
            self._cur_cell = []

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in ('td', 'th') and self._in_cell:
            self._in_cell = False
            self._cur_row.append(''.join(self._cur_cell).strip())
        elif t == 'tr' and self._in_row:
            self._in_row = False
            if any(self._cur_row):
                self._cur_table.append(self._cur_row)
        elif t == 'table' and self._in_table:
            self._in_table = False
            if self._cur_table:
                self.tables.append(self._cur_table)

    def handle_data(self, data):
        if self._in_cell:
            self._cur_cell.append(data)


def _decode_text(data: bytes) -> str:
    for enc in ('utf-8-sig', 'utf-8', 'cp950', 'big5', 'utf-16'):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode('utf-8', errors='replace')


def read_spreadsheet_bytes(data: bytes, filename: str = '') -> dict:
    """Read .xls, .xlsx, HTML-disguised .xls, or .csv bytes into {sheet_name: list[list[str]]}."""
    if data[:8] == OLE2_MAGIC:
        wb = _read_ole2_stream(data)
        return _parse_biff8(wb)
    if data[:4] == ZIP_MAGIC:
        return _parse_xlsx(data)

    text = _decode_text(data)
    head_lower = text[:2048].lower()
    if '<table' in head_lower or '<html' in head_lower:
        parser = _HTMLTableParser()
        parser.feed(text)
        if parser.tables:
            return {f'Sheet{idx + 1}': tbl for idx, tbl in enumerate(parser.tables)}

    reader = csv.reader(io.StringIO(text))
    rows = [[cell.strip() for cell in row] for row in reader if any(c.strip() for c in row)]
    sheet_name = os.path.splitext(os.path.basename(filename))[0] or '案件列表'
    return {sheet_name: rows}


def read_spreadsheet_file(path: str) -> dict:
    with open(path, 'rb') as f:
        return read_spreadsheet_bytes(f.read(), filename=path)
