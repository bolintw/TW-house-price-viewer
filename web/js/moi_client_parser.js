/**
 * Zero-Dependency Pure Browser Parser for Taiwan MOI Real Price Registration (.xls / .csv)
 * Runs 100% locally in browser memory — no server upload, no external libraries.
 */
(function (global) {
  const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
  const CN_DIGITS = { '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

  const decUtf16 = new TextDecoder('utf-16le');
  const decLatin1 = new TextDecoder('latin1');

  function matchMagic(bytes, magic) {
    if (bytes.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) {
      if (bytes[i] !== magic[i]) return false;
    }
    return true;
  }

  /* ==================== OLE2 + BIFF8 .XLS READER ==================== */
  function readOle2Stream(bytes, streamNames = ['Workbook', 'Book']) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sectorShift = dv.getUint16(30, true);
    const miniSectorShift = dv.getUint16(32, true);
    const sectorSize = 1 << sectorShift;
    const miniSectorSize = 1 << miniSectorShift;

    const numFatSectors = dv.getUint32(44, true);
    const firstDirSector = dv.getUint32(48, true);
    const miniCutoff = dv.getUint32(56, true);
    const firstMiniFatSector = dv.getUint32(60, true);
    const firstDifatSector = dv.getUint32(68, true);
    const numDifatSectors = dv.getUint32(72, true);

    const getSector = (secId) => {
      const off = (secId + 1) * sectorSize;
      return bytes.subarray(off, Math.min(bytes.length, off + sectorSize));
    };

    const difat = [];
    for (let i = 0; i < 109; i++) difat.push(dv.getUint32(76 + i * 4, true));
    let curDifat = firstDifatSector;
    for (let d = 0; d < numDifatSectors && curDifat < 0xfffffffa; d++) {
      const sec = getSector(curDifat);
      if (sec.length < sectorSize) break;
      const sdv = new DataView(sec.buffer, sec.byteOffset, sec.byteLength);
      const cnt = sectorSize >> 2;
      for (let i = 0; i < cnt - 1; i++) difat.push(sdv.getUint32(i * 4, true));
      curDifat = sdv.getUint32((cnt - 1) * 4, true);
    }

    const fat = [];
    for (let i = 0; i < Math.min(numFatSectors, difat.length); i++) {
      const secId = difat[i];
      if (secId >= 0xfffffffa) continue;
      const sec = getSector(secId);
      if (sec.length < sectorSize) continue;
      const sdv = new DataView(sec.buffer, sec.byteOffset, sec.byteLength);
      const cnt = sectorSize >> 2;
      for (let j = 0; j < cnt; j++) fat.push(sdv.getUint32(j * 4, true));
    }

    const readChain = (startSec) => {
      const chunks = [];
      let totalLen = 0;
      let cur = startSec;
      const visited = new Set();
      while (cur < 0xfffffffa && !visited.has(cur) && cur < fat.length) {
        visited.add(cur);
        const sec = getSector(cur);
        chunks.push(sec);
        totalLen += sec.length;
        cur = fat[cur];
      }
      const out = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of chunks) {
        out.set(c, pos);
        pos += c.length;
      }
      return out;
    };

    const dirData = readChain(firstDirSector);
    const entries = [];
    for (let i = 0; i + 128 <= dirData.length; i += 128) {
      const edv = new DataView(dirData.buffer, dirData.byteOffset + i, 128);
      const nameLen = edv.getUint16(64, true);
      if (nameLen < 2 || nameLen > 64) continue;
      const name = decUtf16.decode(dirData.subarray(i, i + nameLen - 2));
      const objType = dirData[i + 66];
      const startSec = edv.getUint32(116, true);
      const size = edv.getUint32(120, true);
      entries.push({ name, objType, startSec, size });
    }

    const root = entries.find(e => e.objType === 5);
    const lowerTargets = new Set(streamNames.map(s => s.toLowerCase()));
    const target = entries.find(e => lowerTargets.has(e.name.toLowerCase()));
    if (!target) {
      throw new Error('無法在 Excel 檔案中找到工作表資料（Workbook Stream）');
    }

    if (target.size < miniCutoff && root && firstMiniFatSector < 0xfffffffa) {
      const mfData = readChain(firstMiniFatSector);
      const mfdv = new DataView(mfData.buffer, mfData.byteOffset, mfData.byteLength);
      const miniFat = [];
      for (let i = 0; i + 4 <= mfData.length; i += 4) miniFat.push(mfdv.getUint32(i, true));
      const miniStream = readChain(root.startSec).subarray(0, root.size);
      const out = new Uint8Array(target.size);
      let pos = 0;
      let cur = target.startSec;
      const visited = new Set();
      while (cur < 0xfffffffa && !visited.has(cur) && cur < miniFat.length && pos < target.size) {
        visited.add(cur);
        const off = cur * miniSectorSize;
        const take = Math.min(miniSectorSize, target.size - pos);
        out.set(miniStream.subarray(off, off + take), pos);
        pos += take;
        cur = miniFat[cur];
      }
      return out;
    }
    return readChain(target.startSec).subarray(0, target.size);
  }

  function parseRk(rk) {
    const isDiv100 = rk & 1;
    const isInt = rk & 2;
    let val;
    if (isInt) {
      val = (rk | 0) >> 2;
    } else {
      const buf = new ArrayBuffer(8);
      const dv = new DataView(buf);
      dv.setUint32(0, 0, true);
      dv.setUint32(4, (rk & 0xfffffffc) >>> 0, true);
      val = dv.getFloat64(0, true);
    }
    if (isDiv100) val /= 100.0;
    return Number.isInteger(val) ? Math.trunc(val) : val;
  }

  function parseBiff8(wb) {
    const dv = new DataView(wb.buffer, wb.byteOffset, wb.byteLength);
    const records = [];
    let pos = 0;
    while (pos + 4 <= wb.length) {
      const recId = dv.getUint16(pos, true);
      const recLen = dv.getUint16(pos + 2, true);
      pos += 4;
      const recData = wb.subarray(pos, Math.min(wb.length, pos + recLen));
      pos += recLen;
      records.push({ id: recId, data: recData });
    }

    const sst = [];
    const sheets = [];

    for (let i = 0; i < records.length; i++) {
      const { id, data } = records[i];
      if (id === 0x0085 && data.length >= 8) {
        const rdv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const bofPos = rdv.getUint32(0, true);
        const nameLen = data[6];
        const flags = data[7];
        const name = (flags & 1)
          ? decUtf16.decode(data.subarray(8, 8 + nameLen * 2))
          : decLatin1.decode(data.subarray(8, 8 + nameLen));
        sheets.push({ name, bofPos });
      } else if (id === 0x00fc && data.length >= 8) {
        const chunks = [data];
        while (i + 1 < records.length && records[i + 1].id === 0x003c) {
          i++;
          chunks.push(records[i].data);
        }
        const c0dv = new DataView(chunks[0].buffer, chunks[0].byteOffset, chunks[0].byteLength);
        const uniqueStrings = c0dv.getUint32(4, true);
        let chunkIdx = 0;
        let offset = 8;

        const advance = () => {
          while (chunkIdx < chunks.length && offset >= chunks[chunkIdx].length) {
            chunkIdx++;
            offset = 0;
          }
        };

        const readRaw = (n) => {
          const out = new Uint8Array(n);
          let outPos = 0;
          let left = n;
          while (left > 0 && chunkIdx < chunks.length) {
            advance();
            if (chunkIdx >= chunks.length) break;
            const avail = chunks[chunkIdx].length - offset;
            const take = Math.min(left, avail);
            out.set(chunks[chunkIdx].subarray(offset, offset + take), outPos);
            offset += take;
            outPos += take;
            left -= take;
          }
          return out.subarray(0, outPos);
        };

        for (let s = 0; s < uniqueStrings; s++) {
          advance();
          if (chunkIdx >= chunks.length) break;
          const hdr = readRaw(3);
          if (hdr.length < 3) break;
          const charCount = hdr[0] | (hdr[1] << 8);
          const flags = hdr[2];
          let isUtf16 = Boolean(flags & 0x01);
          const hasExt = Boolean(flags & 0x04);
          const hasRich = Boolean(flags & 0x08);
          let richRuns = 0;
          let extLen = 0;
          if (hasRich) {
            const rb = readRaw(2);
            richRuns = rb[0] | (rb[1] << 8);
          }
          if (hasExt) {
            const eb = readRaw(4);
            extLen = new DataView(eb.buffer, eb.byteOffset, 4).getUint32(0, true);
          }

          let charsLeft = charCount;
          const parts = [];
          while (charsLeft > 0 && chunkIdx < chunks.length) {
            if (offset >= chunks[chunkIdx].length) {
              chunkIdx++;
              if (chunkIdx >= chunks.length) break;
              isUtf16 = Boolean(chunks[chunkIdx][0] & 0x01);
              offset = 1;
            }
            const availBytes = chunks[chunkIdx].length - offset;
            const bpc = isUtf16 ? 2 : 1;
            const availChars = Math.floor(availBytes / bpc);
            if (availChars === 0) {
              chunkIdx++;
              if (chunkIdx >= chunks.length) break;
              isUtf16 = Boolean(chunks[chunkIdx][0] & 0x01);
              offset = 1;
              continue;
            }
            const take = Math.min(charsLeft, availChars);
            const raw = chunks[chunkIdx].subarray(offset, offset + take * bpc);
            offset += take * bpc;
            parts.push(isUtf16 ? decUtf16.decode(raw) : decLatin1.decode(raw));
            charsLeft -= take;
          }
          sst.push(parts.join(''));
          const skip = richRuns * 4 + extLen;
          if (skip > 0) readRaw(skip);
        }
      }
    }

    const result = {};
    for (const sh of sheets) {
      const cells = new Map();
      let maxR = -1;
      let maxC = -1;
      let p = sh.bofPos;
      let lastFormulaCell = null;

      const setCell = (r, c, val) => {
        cells.set(`${r},${c}`, val);
        if (r > maxR) maxR = r;
        if (c > maxC) maxC = c;
      };

      while (p + 4 <= wb.length) {
        const recId = dv.getUint16(p, true);
        const recLen = dv.getUint16(p + 2, true);
        p += 4;
        const recData = wb.subarray(p, Math.min(wb.length, p + recLen));
        p += recLen;
        if (recId === 0x000a) break; // EOF
        const rdv = new DataView(recData.buffer, recData.byteOffset, recData.byteLength);

        if (recId === 0x00fd && recData.length >= 10) {
          const r = rdv.getUint16(0, true);
          const c = rdv.getUint16(2, true);
          const sstIdx = rdv.getUint32(6, true);
          setCell(r, c, sstIdx < sst.length ? sst[sstIdx] : '');
        } else if (recId === 0x0204 && recData.length >= 9) {
          const r = rdv.getUint16(0, true);
          const c = rdv.getUint16(2, true);
          const slen = rdv.getUint16(6, true);
          const flags = recData[8];
          const str = (flags & 1)
            ? decUtf16.decode(recData.subarray(9, 9 + slen * 2))
            : decLatin1.decode(recData.subarray(9, 9 + slen));
          setCell(r, c, str);
        } else if (recId === 0x0203 && recData.length >= 14) {
          const r = rdv.getUint16(0, true);
          const c = rdv.getUint16(2, true);
          const val = rdv.getFloat64(6, true);
          setCell(r, c, Number.isInteger(val) ? Math.trunc(val) : val);
        } else if (recId === 0x027e && recData.length >= 10) {
          const r = rdv.getUint16(0, true);
          const c = rdv.getUint16(2, true);
          setCell(r, c, parseRk(rdv.getUint32(6, true)));
        } else if (recId === 0x00bd && recData.length >= 6) {
          const r = rdv.getUint16(0, true);
          const cFirst = rdv.getUint16(2, true);
          const cLast = rdv.getUint16(recData.length - 2, true);
          for (let idx = 0; idx <= cLast - cFirst; idx++) {
            const off = 4 + idx * 6;
            if (off + 6 <= recData.length) {
              setCell(r, cFirst + idx, parseRk(rdv.getUint32(off + 2, true)));
            }
          }
        } else if (recId === 0x0006 && recData.length >= 14) {
          const r = rdv.getUint16(0, true);
          const c = rdv.getUint16(2, true);
          if (recData[12] === 0xff && recData[13] === 0xff) {
            if (recData[6] === 0) lastFormulaCell = [r, c];
          } else {
            const val = rdv.getFloat64(6, true);
            setCell(r, c, Number.isInteger(val) ? Math.trunc(val) : val);
          }
        } else if (recId === 0x0207 && lastFormulaCell && recData.length >= 3) {
          const slen = rdv.getUint16(0, true);
          const flags = recData[2];
          const str = (flags & 1)
            ? decUtf16.decode(recData.subarray(3, 3 + slen * 2))
            : decLatin1.decode(recData.subarray(3, 3 + slen));
          setCell(lastFormulaCell[0], lastFormulaCell[1], str);
          lastFormulaCell = null;
        }
      }

      if (maxR < 0) {
        result[sh.name] = [];
        continue;
      }
      const rows = [];
      for (let r = 0; r <= maxR; r++) {
        const row = [];
        for (let c = 0; c <= maxC; c++) {
          const v = cells.get(`${r},${c}`);
          row.push(v !== undefined && v !== '' ? String(v).trim() : '');
        }
        rows.push(row);
      }
      result[sh.name] = rows;
    }
    return result;
  }

  function decodeTextBytes(bytes) {
    try {
      const t = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return t.replace(/^\uFEFF/, '');
    } catch {
      try {
        return new TextDecoder('big5').decode(bytes);
      } catch {
        return new TextDecoder('utf-8').decode(bytes);
      }
    }
  }

  function parseCsvText(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cell += ch;
        }
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(cell.trim()); cell = ''; }
        else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push(cell.trim());
          if (row.some(Boolean)) rows.push(row);
          row = [];
          cell = '';
        } else {
          cell += ch;
        }
      }
    }
    if (cell || row.length) {
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
    }
    return rows;
  }

  function readSpreadsheetBytes(bytes, filename = '') {
    if (matchMagic(bytes, OLE2_MAGIC)) {
      return parseBiff8(readOle2Stream(bytes));
    }
    if (matchMagic(bytes, ZIP_MAGIC)) {
      throw new Error(`「${filename}」為 .xlsx 格式。瀏覽器預覽模式請直接拖放從內政部實價查詢網匯出的原始 .xls（或 .csv）檔案即可！`);
    }
    const text = decodeTextBytes(bytes);
    const head = text.slice(0, 2048).toLowerCase();
    if ((head.includes('<table') || head.includes('<html')) && typeof DOMParser !== 'undefined') {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const tables = doc.querySelectorAll('table');
      if (tables.length) {
        const res = {};
        tables.forEach((tbl, idx) => {
          const rows = [];
          tbl.querySelectorAll('tr').forEach(tr => {
            const r = [...tr.querySelectorAll('th,td')].map(td => td.textContent.trim());
            if (r.some(Boolean)) rows.push(r);
          });
          if (rows.length) res[`Sheet${idx + 1}`] = rows;
        });
        if (Object.keys(res).length) return res;
      }
    }
    return { '案件列表': parseCsvText(text) };
  }

  /* ==================== MOI NORMALIZER & MERGER ==================== */
  function normalizeText(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, ' ')
      .trim();
  }

  function parseNumber(s) {
    if (s === null || s === undefined || s === '') return null;
    const cleaned = normalizeText(s).replace(/[,元坪萬%\s]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === 'N/A') return null;
    const n = Number(cleaned);
    if (!Number.isNaN(n)) return n;
    const m = cleaned.match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }

  function parseCnInt(s) {
    const t = normalizeText(s).replace(/[層樓Ff]/g, '').trim();
    if (!t) return null;
    if (/^-?\d+$/.test(t)) return parseInt(t, 10);
    if (t.startsWith('地下')) {
      const sub = parseCnInt(t.slice(2));
      return sub !== null ? -sub : -1;
    }
    if (t.startsWith('B') && /^\d+$/.test(t.slice(1))) return -parseInt(t.slice(1), 10);
    if (t === '十') return 10;
    if (t.includes('十')) {
      const [a, b] = t.split('十');
      const tens = a ? (CN_DIGITS[a] ?? 1) : 1;
      const ones = b ? (CN_DIGITS[b] ?? 0) : 0;
      return tens * 10 + ones;
    }
    return CN_DIGITS[t] !== undefined ? CN_DIGITS[t] : null;
  }

  function parseFloorInfo(raw) {
    const s = normalizeText(raw);
    if (!s) return [null, null, false];
    const parts = s.split('/');
    const flPart = parts[0].trim();
    const totPart = parts.length > 1 ? parts[1].trim() : '';
    const totalFloors = parseCnInt(totPart);
    const subFloors = flPart.split(/[,，、;；]/).map(x => x.trim()).filter(Boolean);
    const parsed = [];
    for (const sf of subFloors) {
      if (['夾層', '屋頂', '騎樓', '陽台', '露台', '防空', '見其他'].some(k => sf.includes(k))) continue;
      const v = parseCnInt(sf);
      if (v !== null) parsed.push(v);
    }
    if (!parsed.length) return [null, totalFloors, false];
    const uniq = [...new Set(parsed)].sort((a, b) => a - b);
    return [uniq[0], totalFloors, uniq.length > 1];
  }

  function parseRocDate(raw) {
    const s = normalizeText(raw);
    if (!s) return [null, '', ''];
    let m = s.match(/^(\d{2,4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/);
    if (m) {
      const y = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const d = parseInt(m[3], 10);
      const adY = y < 1900 ? y + 1911 : y;
      const rocY = y < 1900 ? y : y - 1911;
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const iso = `${adY}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        return [iso, `${rocY}/${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}`, `${rocY}/${String(mo).padStart(2, '0')}`];
      }
    }
    m = s.match(/^(\d{3})(\d{2})(\d{2})$/);
    if (m) {
      const rocY = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const d = parseInt(m[3], 10);
      const adY = rocY + 1911;
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const iso = `${adY}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        return [iso, `${rocY}/${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}`, `${rocY}/${String(mo).padStart(2, '0')}`];
      }
    }
    return [null, s, ''];
  }

  function extractDoorFromAddress(addr) {
    const s = normalizeText(addr);
    const mDoor = s.match(/(\d+號(?:之\d+)?)/);
    const door = mDoor ? mDoor[1] : '';
    const mSub = s.match(/(?:樓|層|F)之(\d+|[一二三四五六七八九十]+)/);
    let sub = '';
    if (mSub) {
      const rawSub = mSub[1];
      const subNum = /^\d+$/.test(rawSub) ? parseInt(rawSub, 10) : parseCnInt(rawSub);
      sub = subNum !== null ? `之${subNum}` : `之${rawSub}`;
    }
    return [door, sub];
  }

  function findMainSheetAndHeader(sheets) {
    const names = Object.keys(sheets).sort((a, b) => (a.includes('案件') ? 0 : 1) - (b.includes('案件') ? 0 : 1) || a.localeCompare(b));
    for (const name of names) {
      const rows = sheets[name];
      for (let i = 0; i < Math.min(6, rows.length); i++) {
        const joined = rows[i].map(normalizeText).join(' ');
        if ((joined.includes('總價') && joined.includes('單價')) || (joined.includes('交易日期') && joined.includes('樓別'))) {
          const title = i > 0 && rows[0] ? normalizeText(rows[0][0]) : '';
          return [name, i, title];
        }
      }
    }
    return [null, null, ''];
  }

  function detectFileKind(header, title, filename) {
    const hdrSet = new Set(header.map(normalizeText));
    if (hdrSet.has('棟及號') || hdrSet.has('建案名稱') || hdrSet.has('解約情形') || title.startsWith('預售屋')) return 'presale';
    if (hdrSet.has('地段位置或門牌') || hdrSet.has('社區簡稱') || title.startsWith('買賣案件')) return 'sales';
    return filename.includes('預售') ? 'presale' : 'sales';
  }

  function indexSubsheet(sheets, keyword) {
    let targetRows = null;
    for (const [name, rows] of Object.entries(sheets)) {
      if (name.includes(keyword) && rows.length > 1) {
        targetRows = rows;
        break;
      }
    }
    if (!targetRows) return [new Map(), []];
    const hdr = targetRows[0].map(normalizeText);
    const grouped = new Map();
    for (let i = 1; i < targetRows.length; i++) {
      const r = targetRows[i];
      if (!r || !r[0]) continue;
      const bid = normalizeText(r[0]).split('-')[0].trim();
      if (!grouped.has(bid)) grouped.set(bid, []);
      grouped.get(bid).push(r);
    }
    return [grouped, hdr];
  }

  function colIdx(header, candidates, def = null) {
    const norm = header.map(normalizeText);
    for (const cand of candidates) {
      const exact = norm.indexOf(cand);
      if (exact >= 0) return exact;
    }
    for (const cand of candidates) {
      const partial = norm.findIndex(h => h.includes(cand));
      if (partial >= 0) return partial;
    }
    return def;
  }

  function extractLocationAndName(title, fallbackName) {
    let location = '';
    let name = fallbackName;
    const mLoc = title.match(/(?:預售屋案件|買賣案件)[:：]\s*([^,，]+?)(?:房地|土地|建物|車位)/);
    if (mLoc) location = mLoc[1].trim();
    const mName = title.match(/(?:建案名稱|社區名稱)[:：]\s*([^,，\u3000]+?)(?:\s{2,}|資料來源|$)/);
    if (mName && mName[1].trim()) name = mName[1].trim();
    return [location, name];
  }

  function parseSingleWorkbook(sheets, filename) {
    const [sheetName, hdrIdx, title] = findMainSheetAndHeader(sheets);
    if (sheetName === null) return null;

    const rows = sheets[sheetName];
    const header = rows[hdrIdx];
    const kind = detectFileKind(header, title, filename);
    const dataRows = rows.slice(hdrIdx + 1);

    const [carMap, carHdr] = indexSubsheet(sheets, '車位');
    const [bldgMap, bldgHdr] = indexSubsheet(sheets, '建物');

    const cId = colIdx(header, ['編號'], 0);
    const cAddr = colIdx(header, ['地段位置或門牌', '建物坐落'], 1);
    const cUnit = colIdx(header, ['棟及號']);
    const cName = colIdx(header, ['建案名稱', '社區簡稱']);
    const cDate = colIdx(header, ['交易日期']);
    const cTotal = colIdx(header, ['總價(萬元)', '總價']);
    const cUp = colIdx(header, ['單價(萬元/坪)', '單價']);
    const cArea = colIdx(header, ['總面積(坪)', '總面積']);
    const cMainRatio = colIdx(header, ['主建物佔比(%)', '主建物佔比']);
    const cType = colIdx(header, ['型態']);
    const cFloor = colIdx(header, ['樓別/樓高', '樓別']);
    const cTarget = colIdx(header, ['交易標的']);
    const cPen = colIdx(header, ['交易筆棟數']);
    const cLayout = colIdx(header, ['建物格局', '建物現況格局']);
    const cCarPrice = colIdx(header, ['車位總價(萬元)', '車位總價']);
    const cUsage = colIdx(header, ['主要用途']);
    const cCancel = colIdx(header, ['解約情形']);
    const cNote = colIdx(header, ['備註']);

    const carCType = colIdx(carHdr, ['車位類別'], 1);
    const carCPrice = colIdx(carHdr, ['車位價格'], 2);
    const carCArea = colIdx(carHdr, ['車位面積'], 3);
    const carCFloor = colIdx(carHdr, ['所在樓層'], 4);

    const bldgCArea = colIdx(bldgHdr, ['建物交易面積', '建物移轉面積'], 1);
    const bldgCComp = colIdx(bldgHdr, ['建築完成日期']);
    const bldgCFl = colIdx(bldgHdr, ['建物分層']);

    const getCell = (r, idx) => (idx === null || idx >= r.length ? '' : normalizeText(r[idx]));
    const round2 = (v) => Math.round(v * 100) / 100;

    const records = [];
    let projectNameFound = '';

    for (let idxRow = 0; idxRow < dataRows.length; idxRow++) {
      const r = dataRows[idxRow];
      if (!r || !r.some(Boolean)) continue;
      const bid = getCell(r, cId) || String(idxRow + 1);
      const [dateIso, dateRoc, ym] = parseRocDate(getCell(r, cDate));
      const totalPrice = parseNumber(getCell(r, cTotal));
      const unitPrice = parseNumber(getCell(r, cUp));
      const totalArea = parseNumber(getCell(r, cArea));
      if (!dateIso || totalPrice === null || unitPrice === null) continue;

      const [floor, totalFloors, multiFloor] = parseFloorInfo(getCell(r, cFloor));
      const mainRatio = parseNumber(getCell(r, cMainRatio));
      const carPrice = parseNumber(getCell(r, cCarPrice)) || 0;
      const usage = getCell(r, cUsage);
      const layout = getCell(r, cLayout);
      const cancelNote = getCell(r, cCancel);
      const note = getCell(r, cNote);
      const addr = getCell(r, cAddr);
      const rawUnit = cUnit !== null ? getCell(r, cUnit) : '';
      if (!projectNameFound && cName !== null) projectNameFound = getCell(r, cName);

      const carsRaw = carMap.get(bid) || [];
      const carDetails = [];
      let carAreaSum = 0;
      for (const cr of carsRaw) {
        const ct = carCType !== null && carCType < cr.length ? normalizeText(cr[carCType]) : '';
        const cpRaw = carCPrice !== null && carCPrice < cr.length ? parseNumber(cr[carCPrice]) : null;
        const cpWan = cpRaw && cpRaw > 10000 ? round2(cpRaw / 10000) : (cpRaw || 0);
        const ca = carCArea !== null && carCArea < cr.length ? (parseNumber(cr[carCArea]) || 0) : 0;
        const cf = carCFloor !== null && carCFloor < cr.length ? normalizeText(cr[carCFloor]) : '';
        carAreaSum += ca;
        carDetails.push({ type: ct, price: cpWan, area: round2(ca), floor: cf });
      }

      let carCount = carDetails.length;
      if (carCount === 0) {
        const penStr = getCell(r, cPen);
        const mCc = penStr.match(/車位[:：]\s*(\d+)/);
        if (mCc) carCount = parseInt(mCc[1], 10);
      }

      const houseArea = totalArea !== null ? round2(totalArea - carAreaSum) : null;
      const housePrice = round2(totalPrice - carPrice);
      const calcUp = houseArea && houseArea > 0 ? round2(housePrice / houseArea) : unitPrice;
      const carUnsplit = Boolean(carCount > 0 && carPrice === 0);

      const bldgsRaw = bldgMap.get(bid) || [];
      let bldgPrivateArea = null;
      let completionDate = '';
      for (const br of bldgsRaw) {
        const bArea = bldgCArea !== null && bldgCArea < br.length ? parseNumber(br[bldgCArea]) : null;
        const bFl = bldgCFl !== null && bldgCFl < br.length ? normalizeText(br[bldgCFl]) : '';
        if (bldgCComp !== null && bldgCComp < br.length && !completionDate) completionDate = normalizeText(br[bldgCComp]);
        if (bFl && bArea !== null) bldgPrivateArea = round2((bldgPrivateArea || 0) + bArea);
      }

      const publicRatio = (houseArea && houseArea > 0 && bldgPrivateArea && bldgPrivateArea <= houseArea)
        ? round2((1 - bldgPrivateArea / houseArea) * 100)
        : null;
      const mainArea = houseArea && mainRatio ? round2((houseArea * mainRatio) / 100) : null;

      const [door, doorSub] = kind === 'sales' ? extractDoorFromAddress(addr) : ['', ''];
      const nonResidential = Boolean(usage && !['住家', '住宅', '集合'].some(k => usage.includes(k)));
      const isPresaleHandover = kind === 'sales' ? note.includes('預售屋') : false;
      const isRelatedParty = ['親友', '員工', '共有人', '關係人', '二親等', '三親等', '特殊關係', '受債權債務影響', '急買急賣'].some(k => note.includes(k));

      records.push({
        id: `${kind}_${filename}_${bid}`,
        source: kind,
        source_file: filename,
        case_no: bid,
        address: addr,
        raw_unit_str: kind === 'presale' ? rawUnit : addr,
        unit: '',
        door,
        door_sub: doorSub,
        floor,
        total_floors: totalFloors,
        floor_raw: getCell(r, cFloor),
        multi_floor: multiFloor,
        date: dateIso,
        date_roc: dateRoc,
        ym,
        total_price: round2(totalPrice),
        unit_price: round2(unitPrice),
        calc_unit_price: calcUp,
        house_price: housePrice,
        total_area: totalArea !== null ? round2(totalArea) : null,
        car_area: round2(carAreaSum),
        house_area: houseArea,
        main_ratio: mainRatio,
        main_area: mainArea,
        bldg_private_area: bldgPrivateArea,
        public_ratio: publicRatio,
        car_price: round2(carPrice),
        car_count: carCount,
        car_details: carDetails,
        car_unsplit: carUnsplit,
        layout,
        building_type: getCell(r, cType),
        target: getCell(r, cTarget),
        usage,
        non_residential: nonResidential,
        cancelled: Boolean(cancelNote),
        cancel_note: cancelNote,
        rough_shell: note.includes('毛胚'),
        is_presale_handover: isPresaleHandover,
        is_related_party: isRelatedParty,
        note,
        completion_date: completionDate,
      });
    }

    const [location, parsedName] = extractLocationAndName(title, projectNameFound);
    return { kind, title, location, project_name: parsedName, records };
  }

  function extractPresaleUnits(rawRecords) {
    let matchesFloor = 0;
    let hasTrailing = 0;
    for (const rec of rawRecords) {
      const raw = normalizeText(rec.raw_unit_str);
      if (!raw || rec.floor === null) continue;
      const m = raw.match(/(\d+)\s*(?:樓號|F號|層號|樓|F|層|號)$/i);
      if (m) {
        hasTrailing++;
        if (parseInt(m[1], 10) === rec.floor) matchesFloor++;
      }
    }
    const trailingIsFloor = hasTrailing > 0 && matchesFloor / hasTrailing >= 0.65;

    for (const rec of rawRecords) {
      const raw = normalizeText(rec.raw_unit_str);
      if (!raw) { rec.unit = '未知戶別'; continue; }
      let unit = '';
      if (trailingIsFloor) {
        unit = raw.replace(/[-_\s]*\d+\s*(?:樓號|F號|層號|樓|F|層|號)$/i, '').trim();
      }
      if (!unit) {
        const mFirst = raw.match(/^\d+\s*(?:樓|F|層)[-_\s]*(.+)$/i);
        if (mFirst && mFirst[1].trim()) unit = mFirst[1].trim();
      }
      if (!unit) {
        const mBldg = raw.match(/^([A-Za-z]+\d*棟(?:\d+號)?|[A-Za-z]+\d*戶?|\d+棟[A-Za-z0-9]+戶?)/);
        if (mBldg) unit = mBldg[1];
      }
      if (!unit) {
        const [door, sub] = extractDoorFromAddress(raw);
        unit = door ? `${door}${sub}` : raw;
      }
      rec.unit = unit.trim();
    }
  }

  function detectLuxuryCaps(records, location) {
    const thresholds = (location.includes('臺北市') || location.includes('台北市'))
      ? [7000, 6000, 4000]
      : (location.includes('新北市') ? [6000, 7000, 4000] : [4000, 6000, 7000]);

    const byUnit = new Map();
    for (const r of records) {
      r.near_luxury_cap = false;
      r.luxury_cap_threshold = null;
      if (!r.cancelled && !r.non_residential && r.floor !== null) {
        if (!byUnit.has(r.unit)) byUnit.set(r.unit, []);
        byUnit.get(r.unit).push(r);
      }
    }

    let detected = null;
    for (const uRecs of byUnit.values()) {
      for (const th of thresholds) {
        const near = uRecs.filter(r => r.total_price >= th - 25 && r.total_price <= th);
        if (near.length >= 4 && new Set(near.map(r => r.floor)).size >= 4) {
          detected = th;
          for (const r of near) {
            r.near_luxury_cap = true;
            r.luxury_cap_threshold = th;
          }
          break;
        }
      }
    }
    return detected;
  }

  function naturalSort(a, b) {
    const pa = String(a).split(/(\d+)/);
    const pb = String(b).split(/(\d+)/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const sa = pa[i] || '';
      const sb = pb[i] || '';
      if (sa === sb) continue;
      const na = /^\d+$/.test(sa) ? parseInt(sa, 10) : null;
      const nb = /^\d+$/.test(sb) ? parseInt(sb, 10) : null;
      if (na !== null && nb !== null) return na - nb;
      return sa.localeCompare(sb, 'zh-Hant');
    }
    return 0;
  }

  function daysBetween(isoA, isoB) {
    const [ya, ma, da] = isoA.split('-').map(Number);
    const [yb, mb, db] = isoB.split('-').map(Number);
    return Math.abs((Date.UTC(ya, ma - 1, da) - Date.UTC(yb, mb - 1, db)) / 86400000);
  }

  function mergeProjectDatasets(projectName, parsedFiles, sourceFiles) {
    const round2 = (v) => Math.round(v * 100) / 100;
    let presaleRecs = [];
    let salesRecs = [];
    let location = '';
    let inferredName = '';

    for (const pf of parsedFiles) {
      if (!pf) continue;
      if (pf.location && !location) location = pf.location;
      if (pf.project_name && !inferredName) inferredName = pf.project_name;
      if (pf.kind === 'presale') presaleRecs.push(...pf.records);
      else salesRecs.push(...pf.records);
    }

    const dedup = (recs) => {
      const seen = new Set();
      return recs.filter(r => {
        const k = `${r.raw_unit_str}|${r.floor}|${r.date}|${r.total_price}|${r.unit_price}|${r.cancel_note}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    };

    presaleRecs = dedup(presaleRecs);
    salesRecs = dedup(salesRecs);

    if (presaleRecs.length) extractPresaleUnits(presaleRecs);

    if (salesRecs.length) {
      const uniqDoors = new Set(salesRecs.map(r => r.door).filter(Boolean));
      for (const r of salesRecs) {
        if (r.door && r.door_sub) {
          r.sales_unit_label = uniqDoors.size === 1 ? r.door_sub : `${r.door}${r.door_sub}`;
        } else if (r.door) {
          r.sales_unit_label = r.door;
        } else {
          r.sales_unit_label = '未知戶別';
        }
        r.unit = r.sales_unit_label;
      }
    }

    const doorToUnit = {};
    const unitToDoor = {};
    let matchedHandoverCount = 0;
    let resaleCount = 0;
    let mergedRecords = [];

    if (presaleRecs.length && salesRecs.length) {
      const activeP = presaleRecs.filter(r => !r.cancelled);
      const pByDft = new Map();
      const pByDfh = new Map();
      for (const pr of activeP) {
        const k1 = `${pr.date}|${pr.floor}|${pr.total_price}`;
        const k2 = `${pr.date}|${pr.floor}|${pr.house_price}`;
        if (!pByDft.has(k1)) pByDft.set(k1, []);
        pByDft.get(k1).push(pr.unit);
        if (!pByDfh.has(k2)) pByDfh.set(k2, []);
        pByDfh.get(k2).push(pr.unit);
      }

      const votes = new Map();
      const addVote = (sk, u, w) => {
        if (!votes.has(sk)) votes.set(sk, new Map());
        const m = votes.get(sk);
        m.set(u, (m.get(u) || 0) + w);
      };

      for (const sr of salesRecs) {
        const sk = sr.sales_unit_label;
        if (!sk || sk === '未知戶別') continue;
        const c1 = pByDft.get(`${sr.date}|${sr.floor}|${sr.total_price}`) || [];
        if (c1.length === 1) addVote(sk, c1[0], 2);
        else {
          const c2 = pByDfh.get(`${sr.date}|${sr.floor}|${sr.house_price}`) || [];
          if (c2.length === 1) addVote(sk, c2[0], 1);
        }
      }

      const pairs = [];
      for (const [sk, uMap] of votes.entries()) {
        for (const [u, cnt] of uMap.entries()) pairs.push({ cnt, sk, u });
      }
      pairs.sort((a, b) => b.cnt - a.cnt);
      const usedDoors = new Set();
      const usedUnits = new Set();
      for (const { sk, u } of pairs) {
        if (!usedDoors.has(sk) && !usedUnits.has(u)) {
          doorToUnit[sk] = u;
          unitToDoor[u] = sk;
          usedDoors.add(sk);
          usedUnits.add(u);
        }
      }

      const pByUfd = new Map();
      const pByUf = new Map();
      for (const pr of activeP) {
        pr.door = unitToDoor[pr.unit] || '';
        pr.record_type = 'presale';
        pByUfd.set(`${pr.unit}|${pr.floor}|${pr.date}`, pr);
        const uf = `${pr.unit}|${pr.floor}`;
        if (!pByUf.has(uf)) pByUf.set(uf, []);
        pByUf.get(uf).push(pr);
      }
      for (const pr of presaleRecs) {
        if (pr.cancelled) {
          pr.door = unitToDoor[pr.unit] || '';
          pr.record_type = 'presale_cancelled';
        }
      }

      const unmatchedSales = [];
      const matchedIds = new Set();
      for (const sr of salesRecs) {
        if (doorToUnit[sr.sales_unit_label]) sr.unit = doorToUnit[sr.sales_unit_label];
        let match = pByUfd.get(`${sr.unit}|${sr.floor}|${sr.date}`);
        if (!match && sr.is_presale_handover) {
          const cands = pByUf.get(`${sr.unit}|${sr.floor}`) || [];
          for (const cand of cands) {
            if (matchedIds.has(cand.id)) continue;
            if (daysBetween(sr.date, cand.date) <= 14 && (
              Math.abs(sr.total_price - cand.total_price) <= 10 ||
              Math.abs(sr.house_price - cand.house_price) <= 10
            )) {
              match = cand;
              break;
            }
          }
        }

        if (match) {
          matchedIds.add(match.id);
          matchedHandoverCount++;
          sr.record_type = 'presale_handover';
          match.handover = {
            date: sr.date,
            date_roc: sr.date_roc,
            total_price: sr.total_price,
            unit_price: sr.unit_price,
            total_area: sr.total_area,
            house_area: sr.house_area,
            car_area: sr.car_area,
            car_price: sr.car_price,
            car_count: sr.car_count,
            car_details: sr.car_details,
            main_ratio: sr.main_ratio,
            bldg_private_area: sr.bldg_private_area,
            public_ratio: sr.public_ratio,
            area_diff: round2((sr.total_area || 0) - (match.total_area || 0)),
            house_area_diff: round2((sr.house_area || 0) - (match.house_area || 0)),
            unit_price_diff: round2(sr.unit_price - match.unit_price),
            extra_car_added: sr.car_count > match.car_count,
            door: sr.door,
            address: sr.address,
            completion_date: sr.completion_date,
          };
          if (!match.layout && sr.layout) match.layout = sr.layout;
          if (!match.completion_date && sr.completion_date) match.completion_date = sr.completion_date;
          if (sr.address) match.door_address = sr.address;
        } else {
          const priors = (pByUf.get(`${sr.unit}|${sr.floor}`) || []).filter(p => p.date < sr.date);
          if (priors.length) {
            const prior = priors.sort((a, b) => a.date.localeCompare(b.date))[priors.length - 1];
            sr.record_type = 'resale';
            resaleCount++;
            sr.prior_tx = {
              date: prior.date,
              date_roc: prior.date_roc,
              total_price: prior.total_price,
              unit_price: prior.unit_price,
              car_price: prior.car_price,
              car_area: prior.car_area,
              car_count: prior.car_count,
              price_gain: round2(sr.total_price - prior.total_price),
              unit_price_gain: round2(sr.unit_price - prior.unit_price),
              pct_gain: prior.unit_price ? round2((sr.unit_price / prior.unit_price - 1) * 100) : null,
            };
            if (sr.car_unsplit) {
              if (prior.car_price > 0 && (prior.car_count === sr.car_count || sr.car_count === 0)) {
                sr.prior_car_price = prior.car_price;
              }
              if (sr.car_area === 0 && prior.car_area > 0 && (prior.car_count === sr.car_count || sr.car_count === 0)) {
                sr.inferred_car_area = prior.car_area;
                if (sr.total_area) sr.house_area = round2(sr.total_area - prior.car_area);
              }
            }
          } else {
            sr.record_type = sr.is_presale_handover ? 'presale_handover' : 'existing_sale';
          }
          unmatchedSales.push(sr);
        }
      }
      mergedRecords = [...presaleRecs, ...unmatchedSales];
    } else if (presaleRecs.length) {
      for (const pr of presaleRecs) pr.record_type = pr.cancelled ? 'presale_cancelled' : 'presale';
      mergedRecords = [...presaleRecs];
    } else {
      const byUf = new Map();
      const sortedS = [...salesRecs].sort((a, b) => a.date.localeCompare(b.date));
      for (const sr of sortedS) {
        const key = `${sr.unit}|${sr.floor}`;
        if (!byUf.has(key)) byUf.set(key, []);
        const list = byUf.get(key);
        if (list.length) {
          const prior = list[list.length - 1];
          sr.record_type = 'resale';
          resaleCount++;
          sr.prior_tx = {
            date: prior.date,
            date_roc: prior.date_roc,
            total_price: prior.total_price,
            unit_price: prior.unit_price,
            car_price: prior.car_price,
            car_area: prior.car_area,
            car_count: prior.car_count,
            price_gain: round2(sr.total_price - prior.total_price),
            unit_price_gain: round2(sr.unit_price - prior.unit_price),
            pct_gain: prior.unit_price ? round2((sr.unit_price / prior.unit_price - 1) * 100) : null,
          };
          if (sr.car_unsplit && prior.car_price > 0) sr.prior_car_price = prior.car_price;
        } else {
          sr.record_type = sr.is_presale_handover ? 'presale_handover' : 'existing_sale';
        }
        list.push(sr);
      }
      mergedRecords = [...salesRecs];
    }

    const capThreshold = detectLuxuryCaps(mergedRecords, location);
    if (salesRecs.length) detectLuxuryCaps(salesRecs, location);

    const sortRecs = (a, b) => a.date.localeCompare(b.date) || naturalSort(a.unit, b.unit) || ((a.floor || 0) - (b.floor || 0));
    mergedRecords.sort(sortRecs);
    salesRecs.sort(sortRecs);

    const activeMerged = mergedRecords.filter(r => !r.cancelled);
    const byUnit = new Map();
    for (const r of activeMerged) {
      if (!byUnit.has(r.unit)) byUnit.set(r.unit, []);
      byUnit.get(r.unit).push(r);
    }

    const avg = (arr) => arr.length ? round2(arr.reduce((a, b) => a + b, 0) / arr.length) : null;
    const unitsMeta = [...byUnit.keys()].sort(naturalSort).map(u => {
      const urs = byUnit.get(u);
      const fls = urs.map(r => r.floor).filter(f => f !== null);
      const tps = urs.map(r => r.total_price).filter(Boolean);
      return {
        unit: u,
        door: unitToDoor[u] || urs[0]?.door || '',
        count: urs.length,
        floors_min: fls.length ? Math.min(...fls) : null,
        floors_max: fls.length ? Math.max(...fls) : null,
        avg_house_area: avg(urs.map(r => r.house_area).filter(Boolean)),
        avg_main_ratio: avg(urs.map(r => r.main_ratio).filter(Boolean)),
        avg_unit_price: avg(urs.map(r => r.unit_price).filter(Boolean)),
        min_total_price: tps.length ? Math.round(Math.min(...tps) * 10) / 10 : null,
        max_total_price: tps.length ? Math.round(Math.max(...tps) * 10) / 10 : null,
        cap_count: urs.filter(r => r.near_luxury_cap).length,
        rough_count: urs.filter(r => r.rough_shell).length,
        commercial_only: urs.every(r => r.non_residential),
      };
    });

    const spotPrices = activeMerged
      .filter(r => r.car_count > 0 && r.car_price > 0)
      .map(r => r.car_price / r.car_count)
      .sort((a, b) => a - b);
    const medianCarSpot = spotPrices.length ? Math.round(spotPrices[Math.floor(spotPrices.length / 2)] * 10) / 10 : 0;

    const allFloors = activeMerged.map(r => r.floor).filter(f => f !== null);
    const allTotFloors = activeMerged.map(r => r.total_floors).filter(f => f !== null);
    const allDates = activeMerged.map(r => r.date).filter(Boolean);
    const compDates = mergedRecords.map(r => r.completion_date).filter(Boolean);
    const compCounts = new Map();
    for (const d of compDates) compCounts.set(d, (compCounts.get(d) || 0) + 1);
    const topComp = [...compCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';

    // Representative street address (without floor) for automatic map geocoding
    const addrCounts = new Map();
    for (const r of (salesRecs.length ? salesRecs : mergedRecords)) {
      if (r.non_residential) continue;
      const addr = normalizeText(r.door_address || r.address || '');
      if (!addr || addr.includes('地號')) continue;
      const m = addr.match(/^(.+?\d+號)/);
      if (m) addrCounts.set(m[1], (addrCounts.get(m[1]) || 0) + 1);
    }
    let repAddress = '';
    if (addrCounts.size) {
      repAddress = [...addrCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const mCity = location.match(/^(.{2}[縣市])/);
      if (mCity && !repAddress.startsWith(mCity[1])) repAddress = mCity[1] + repAddress;
    } else {
      repAddress = `${location}${projectName || inferredName}`.trim();
    }

    const finalName = projectName || inferredName || '本機預覽建案';
    return {
      id: `preview_${finalName}_${Date.now()}`,
      name: finalName,
      official_name: inferredName || finalName,
      location,
      representative_address: repAddress,
      coords: null,
      completion_date: topComp,
      source_files: [...sourceFiles].sort(),
      has_presale: presaleRecs.length > 0,
      has_sales: salesRecs.length > 0,
      is_client_preview: true,
      door_to_unit: doorToUnit,
      unit_to_door: unitToDoor,
      units: unitsMeta,
      floors_min: allFloors.length ? Math.min(...allFloors) : 1,
      floors_max: allFloors.length ? Math.max(...allFloors) : 1,
      total_floors: allTotFloors.length ? Math.max(...allTotFloors) : (allFloors.length ? Math.max(...allFloors) : 1),
      date_min: allDates.length ? allDates[0] : '',
      date_max: allDates.length ? allDates[allDates.length - 1] : '',
      records: mergedRecords,
      sales_records: salesRecs,
      stats: {
        total_merged: mergedRecords.length,
        active_count: activeMerged.length,
        presale_count: presaleRecs.length,
        sales_count: salesRecs.length,
        matched_handover_count: matchedHandoverCount,
        resale_count: resaleCount,
        cancelled_count: mergedRecords.filter(r => r.cancelled).length,
        rough_shell_count: activeMerged.filter(r => r.rough_shell).length,
        luxury_cap_count: activeMerged.filter(r => r.near_luxury_cap).length,
        luxury_cap_threshold: capThreshold,
        non_residential_count: activeMerged.filter(r => r.non_residential).length,
        related_party_count: activeMerged.filter(r => r.is_related_party).length,
        car_unsplit_count: activeMerged.filter(r => r.car_unsplit).length,
        median_car_spot_price: medianCarSpot,
      },
    };
  }

  /**
   * Public API: parse array of { name: string, bytes: Uint8Array } -> ProjectData
   */
  function parseFilesBytes(projectName, fileEntries) {
    if (!fileEntries || !fileEntries.length) {
      throw new Error('請至少選擇一個內政部實價登錄 .xls 或 .csv 檔案。');
    }
    const parsedFiles = [];
    const sourceFiles = [];
    const errors = [];

    for (const f of fileEntries) {
      try {
        const sheets = readSpreadsheetBytes(f.bytes, f.name);
        const parsed = parseSingleWorkbook(sheets, f.name);
        if (parsed && parsed.records.length) {
          parsedFiles.push(parsed);
          sourceFiles.push(f.name);
        } else {
          errors.push(`「${f.name}」未偵測到內政部實價登錄欄位（需含交易日期、總價、單價與樓別）`);
        }
      } catch (err) {
        errors.push(err.message || `「${f.name}」解析失敗`);
      }
    }

    if (!parsedFiles.length) {
      throw new Error(errors.join('；') || '未能解析出有效的內政部實價登錄紀錄，請確認檔案來源為「內政部不動產交易實價查詢服務網」匯出的原始 Excel (.xls)。');
    }

    const proj = mergeProjectDatasets(projectName, parsedFiles, sourceFiles);
    if (proj.stats.active_count < 2) {
      throw new Error(`僅解析出 ${proj.stats.active_count} 筆有效紀錄，樣本過少無法進行樓層與戶別價差分析，請確認檔案完整。`);
    }
    return proj;
  }

  async function parseBrowserFiles(projectName, fileList) {
    const entries = [];
    for (const f of fileList) {
      const buf = await f.arrayBuffer();
      entries.push({ name: f.name, bytes: new Uint8Array(buf) });
    }
    return parseFilesBytes(projectName, entries);
  }

  global.HPTClientParser = {
    parseFilesBytes,
    parseBrowserFiles,
  };
})(typeof window !== 'undefined' ? window : globalThis);
