import * as XLSX from 'xlsx';
import { isMarker, parseShiftCode, splitCellCodes } from './shifts';
import type { Shift } from './types';

export interface ParsedSchedule {
  year: number;
  month: number;
  person: string;
  shifts: Shift[];
  /** 沒有算進去或需要人確認的格子,要顯示給使用者看。 */
  notices: string[];
}

const TITLE_RE = /(\d{2,3})年(\d{1,2})月/;

function pickDataSheet(wb: XLSX.WorkBook): { name: string; ws: XLSX.WorkSheet; year: number; month: number } {
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const a1 = ws['A1']?.v;
    if (typeof a1 !== 'string') continue;
    const m = a1.match(TITLE_RE);
    if (!m) continue;
    const rocYear = Number(m[1]);
    const month = Number(m[2]);
    return { name, ws, year: rocYear + 1911, month };
  }
  throw new Error('No sheet with 民國年月 title found');
}

function findPersonCol(rows: unknown[][], person: string): number {
  const header = rows[1];
  if (!header) throw new Error('Header row (row 2) missing');
  for (let c = 2; c < header.length; c++) {
    if (String(header[c] ?? '').trim() === person) return c;
  }
  throw new Error(`Person "${person}" not found in header`);
}

function parseDateCell(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 1 || n > 31) return null;
  return n;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

// ── 第二種格式:每人一組欄位 ────────────────────────────────────────────
// 第 1 列標題含年月;第 2 列 A 欄「日期」,每人一個合併欄位「姓名(編號)」;
// 第 3 列每人第一欄是「班別」,後面接各時薪欄;第 4 列起一天一列。
// 只讀班別。表內填好的時數與金額不拿來計算,時數欄只用來提醒「沒班別卻有時數」。
// 同一份檔案通常有應稅、免稅兩張這種表,以應稅表為準,另一張用來核對班別。

/** 會出現在班別欄、目前不計時的字樣。和 marker 不同:略過時要告訴使用者。 */
const SKIPPED_CODES: ReadonlySet<string> = new Set(['報到']);

interface PersonBlock {
  name: string;
  label: string;
  col: number;
  /** 這個人的欄位範圍(不含) */
  endCol: number;
}

interface GridSheet {
  name: string;
  rows: unknown[][];
  persons: PersonBlock[];
}

function cellText(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function sheetRows(ws: XLSX.WorkSheet): unknown[][] {
  return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) as unknown[][];
}

function findGridSheets(wb: XLSX.WorkBook): GridSheet[] {
  const out: GridSheet[] = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    const rows = sheetRows(ws);
    const header = rows[1];
    const sub = rows[2];
    if (!header || !sub || cellText(header[0]) !== '日期') continue;

    const persons: PersonBlock[] = [];
    for (let c = 2; c < sub.length; c++) {
      const label = cellText(header[c]);
      if (cellText(sub[c]) !== '班別' || label === '') continue;
      const name = label.replace(/\s*[(（][^()（）]*[)）]\s*$/, '').trim();
      persons.push({ name, label, col: c, endCol: Infinity });
    }
    persons.forEach((p, i) => (p.endCol = persons[i + 1]?.col ?? Infinity));
    if (persons.length > 0) out.push({ name, rows, persons });
  }
  // 應稅表排第一
  return out.sort((a, b) => Number(b.name.includes('應稅')) - Number(a.name.includes('應稅')));
}

function dayRows(sheet: GridSheet): Map<number, unknown[]> {
  const out = new Map<number, unknown[]>();
  for (let r = 3; r < sheet.rows.length; r++) {
    const row = sheet.rows[r] ?? [];
    const text = cellText(row[0]);
    if (!/^\d{1,2}$/.test(text)) {
      if (out.size > 0) break;
      continue;
    }
    const day = Number(text);
    if (out.has(day)) throw new Error(`「${sheet.name}」的日期欄有重複的 ${day} 日,未計算。`);
    out.set(day, row);
  }
  return out;
}

function parseGridWorkbook(grids: GridSheet[], person: string): ParsedSchedule {
  const primary = grids[0]!;
  const title = cellText(primary.rows[0]?.[0]).match(TITLE_RE);
  if (!title) throw new Error(`「${primary.name}」第 1 列找不到「OOO年O月」,無法判斷月份。`);
  const year = Number(title[1]) + 1911;
  const month = Number(title[2]);
  if (month < 1 || month > 12) throw new Error(`「${primary.name}」標題的月份 ${month} 不合理,未計算。`);

  const matches = primary.persons.filter((p) => p.name === person || p.label === person);
  if (matches.length === 0) {
    throw new Error(`檔案裡找不到「${person}」。可選的人員:${primary.persons.map((p) => p.name).join('、')}`);
  }
  if (matches.length > 1) {
    throw new Error(`檔案裡有 ${matches.length} 位「${person}」,請輸入完整欄位名稱:${matches.map((p) => p.label).join('、')}`);
  }
  const block = matches[0]!;

  const days = dayRows(primary);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let d = 1; d <= daysInMonth; d++) {
    if (!days.has(d)) throw new Error(`「${primary.name}」缺少 ${month}/${d} 這一列,未計算。`);
  }
  if (days.size !== daysInMonth) {
    throw new Error(`「${primary.name}」的日期列超出 ${month} 月的 ${daysInMonth} 天,請確認標題的月份。`);
  }

  const allEmpty = [...days.values()].every((row) => primary.persons.every((p) => cellText(row[p.col]) === ''));
  if (allEmpty) {
    throw new Error(`「${primary.name}」的班別欄全部是空的(可能是還沒填班或還沒算過的公式模板),未計算。`);
  }

  const notices: string[] = [];
  const weekdayMismatch = [...days].some(([d, row]) => {
    const shown = cellText(row[1]);
    return /^[日一二三四五六]$/.test(shown) && shown !== '日一二三四五六'[new Date(Date.UTC(year, month - 1, d)).getUTCDay()];
  });
  if (weekdayMismatch) notices.push(`檔案的星期欄和 ${year} 年 ${month} 月的月曆對不上,請確認標題的年月。`);

  const shifts: Shift[] = [];
  const unknown: string[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const row = days.get(d)!;
    const cell = cellText(row[block.col]);
    if (cell === '') {
      const filled = row.slice(block.col + 1, block.endCol).some((v) => typeof v === 'number' && v !== 0);
      if (filled) notices.push(`${month}/${d} 班別是空的,但原表填了時數,未計入。`);
      continue;
    }
    const codes = splitCellCodes(cell);
    if (codes.length === 0) unknown.push(`${month}/${d}「${cell}」`);
    for (const code of codes) {
      if (isMarker(code)) continue;
      if (SKIPPED_CODES.has(code)) {
        notices.push(`${month}/${d}「${code}」已略過:不計時、0 元。`);
        continue;
      }
      try {
        parseShiftCode(code);
      } catch {
        unknown.push(`${month}/${d}「${code}」`);
        continue;
      }
      shifts.push({ date: `${year}-${pad2(month)}-${pad2(d)}`, code });
    }
  }
  if (unknown.length > 0) {
    throw new Error(`有 ${unknown.length} 格班別無法辨認,未計算:${unknown.join('、')}`);
  }

  for (const other of grids.slice(1)) {
    const otherBlock = other.persons.find((p) => p.label === block.label);
    if (!otherBlock) {
      notices.push(`「${other.name}」裡沒有這位人員,無法核對班別。`);
      continue;
    }
    const otherDays = dayRows(other);
    for (let d = 1; d <= daysInMonth; d++) {
      const a = cellText(days.get(d)![block.col]);
      const b = cellText(otherDays.get(d)?.[otherBlock.col]);
      if (a !== b) {
        notices.push(`${month}/${d} 兩張表的班別不同:「${primary.name}」是「${a || '空白'}」、「${other.name}」是「${b || '空白'}」,以前者計算。`);
      }
    }
  }

  return { year, month, person: block.name, shifts, notices };
}

/** 檔案裡可選的人員姓名(兩種格式皆可),給畫面列選項用。 */
export function listPersons(wb: XLSX.WorkBook): string[] {
  const grids = findGridSheets(wb);
  if (grids.length > 0) return grids[0]!.persons.map((p) => p.name);
  try {
    const header = sheetRows(pickDataSheet(wb).ws)[1] ?? [];
    const names = header.slice(2).map(cellText).filter((s) => s.length >= 2 && s !== '日期' && s !== '星期');
    return [...new Set(names)];
  } catch {
    return [];
  }
}

export function parseScheduleWorkbook(wb: XLSX.WorkBook, person: string): ParsedSchedule {
  const grids = findGridSheets(wb);
  if (grids.length > 0) return parseGridWorkbook(grids, person);
  if (wb.SheetNames.includes('班表輸入')) {
    throw new Error('這份檔案的班別填在「班表輸入」工作表,目前還不支援這種模板;請改上傳班別已填入薪資表的版本。');
  }

  const { ws, year, month } = pickDataSheet(wb);
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) as unknown[][];
  const col = findPersonCol(rows, person);

  const shifts: Shift[] = [];
  let seenDayOne = false;

  for (let r = 2; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    const day = parseDateCell(row[0]);
    if (day === null) {
      if (seenDayOne) break;
      continue;
    }
    if (!seenDayOne && day === 1) seenDayOne = true;
    if (!seenDayOne) continue;

    const raw = row[col];
    const cell = raw === null || raw === undefined ? '' : String(raw).trim();
    if (cell === '') continue;

    // 一格可能寫了多個班碼(歷史異常如 "M,20-24"),要拆開分別計時;
    // marker(X 預假 / * 會議 / ACLS 上課)不是班,跳過。
    const date = `${year}-${pad2(month)}-${pad2(day)}`;
    for (const code of splitCellCodes(cell)) {
      if (isMarker(code)) continue;
      shifts.push({ date, code });
    }
  }

  return { year, month, person, shifts, notices: [] };
}

export function parseSchedule(filepath: string, person: string): ParsedSchedule {
  const wb = XLSX.readFile(filepath);
  return parseScheduleWorkbook(wb, person);
}
