// Export for the Rosamond tracker: a styled .xlsx file and a print-ready report (saved as PDF from the print dialog).
// Loaded only when Export is used. No outside libraries: the .xlsx is built here as a small zip of XML files.

const xmlEsc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const cssStr = s => String(s ?? '').replace(/[\\"<>\n\r]/g, ' ');
const htmlEsc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- zip (stored, no compression) ---------- */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zip(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  const now = new Date(), dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff, dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  for (const [name, text] of files) {
    const nb = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, dt, true); h.setUint16(12, dd, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
    h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), nb, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, dt, true); c.setUint16(14, dd, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
    c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nb);
    off += 30 + nb.length + data.length;
  }
  const csize = central.reduce((n, p) => n + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

/* ---------- xlsx ---------- */
const colName = i => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const serial = key => { const [y, m, d] = key.split('-').map(Number); return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5; };
// style ids, matching cellXfs below
const ST = { title: 1, sub: 2, head: 3, text: 4, date: 5, urgent: 6, high: 7, group: 8, late: 9, done: 10, mid: 11 };
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="mmm d, yyyy"/></numFmts>
<fonts count="7">
<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="16"/><color rgb="FF121212"/><name val="Calibri"/><family val="2"/></font>
<font><sz val="11"/><color rgb="FF5B6670"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FFB00D07"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FF121212"/><name val="Calibri"/><family val="2"/></font>
<font><sz val="11"/><color rgb="FF8A949C"/><name val="Calibri"/><family val="2"/></font>
</fonts>
<fills count="6">
<fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1F3A4A"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE3120B"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFBE3E2"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE3ECF0"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FFD5DDE2"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="12">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="0" fontId="5" fillId="5" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
<xf numFmtId="164" fontId="4" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>
<xf numFmtId="0" fontId="6" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

export function xlsx(rep) {
  const cols = [['Task', 46], ['Assigned to', 18], ['Priority', 11], ['Status', 22], ['Category', 18], ['Due', 14], ['PID', 12], ['AID', 16], ['Requested by', 16], ['Checklist', 12]];
  if (rep.opts.checks) cols.push(['Steps', 40]);
  if (rep.opts.notes) cols.push(['Notes', 50]);
  cols.push(['Completed', 14]);
  const rows = [];
  const cell = (c, r, v, s) => {
    const ref = colName(c) + r;
    if (v === null || v === undefined || v === '') return s ? `<c r="${ref}" s="${s}"/>` : '';
    if (typeof v === 'number') return `<c r="${ref}" s="${s || 0}"><v>${v}</v></c>`;
    return `<c r="${ref}" s="${s || 0}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  };
  let r = 1;
  rows.push(`<row r="${r}" ht="24" customHeight="1">${cell(0, r, rep.title, ST.title)}</row>`); r++;
  rows.push(`<row r="${r}">${cell(0, r, rep.subtitle, ST.sub)}</row>`); r++;
  rows.push(`<row r="${r}">${cell(0, r, rep.summary, ST.sub)}</row>`); r++;
  r++;
  const headRow = r;
  rows.push(`<row r="${r}" ht="20" customHeight="1">${cols.map(([n], i) => cell(i, r, n, ST.head)).join('')}</row>`); r++;
  const line = (v, s) => {
    const pr = v.pri === 1 ? ST.urgent : v.pri === 2 ? ST.high : ST.mid, txt = v.done ? ST.done : ST.text;
    const vals = [[v.title, txt], [v.who.join(', '), txt], [v.priLabel, v.done ? ST.done : pr], [v.statusLabel, txt], [v.cat, txt], [v.due ? serial(v.due) : '', v.late ? ST.late : ST.date], [v.pid, txt], [v.aid, txt], [v.req, txt], [v.checkN ? `${v.checkOk} of ${v.checkN}` : '', txt]];
    if (rep.opts.checks) vals.push([v.checks.map(c => (c.done ? '[x] ' : '[ ] ') + c.t).join('\n'), txt]);
    if (rep.opts.notes) vals.push([v.notes, txt]);
    vals.push([v.doneAt ? serial(v.doneAt) : '', ST.date]);
    rows.push(`<row r="${r}">${vals.map(([x, st], i) => cell(i, r, x, st)).join('')}</row>`); r++;
  };
  const sections = [...rep.groups, ...(rep.recent.length ? [['Completed in the last 30 days', rep.recent]] : [])];
  const seen = new Set(); // grouped by person, a shared task is in more than one section; list it once here
  for (const [, all] of sections) {
    const list = all.filter(v => !seen.has(v.id) && seen.add(v.id));
    list.forEach(v => line(v)); // no section rows, so sorting and filtering in Excel keep working
  }
  const last = Math.max(r - 1, headRow);
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<dimension ref="A1:${colName(cols.length - 1)}${last}"/>
<sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
<cols>${cols.map(([, w], i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>
<sheetData>${rows.join('')}</sheetData>
<autoFilter ref="A${headRow}:${colName(cols.length - 1)}${last}"/>
<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
  const files = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`],
    ['docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEsc(rep.title)}</dc:title><dc:creator>${xmlEsc(rep.preparedBy)}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</dcterms:created></cp:coreProperties>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Tasks" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Tasks!$A$${headRow}:$${colName(cols.length - 1)}$${last}</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">Tasks!$${headRow}:$${headRow}</definedName></definedNames></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLES],
    ['xl/worksheets/sheet1.xml', sheet]
  ];
  return zip(files);
}

/* ---------- printable report ---------- */
const fmtDate = k => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
export function reportHtml(rep) {
  const chip = n => `<span class="rp-who" style="--c:${htmlEsc(rep.colorOf[n] || '#5b6670')}">${htmlEsc(n)}</span>`;
  const row = v => {
    const sub = [v.pid ? `PID ${htmlEsc(v.pid)}` : '', v.aid ? `AID ${htmlEsc(v.aid)}` : '', v.req ? `Requested by ${htmlEsc(v.req)}` : '', v.checkN ? `${v.checkOk} of ${v.checkN} steps done` : ''].filter(Boolean).join('<i>·</i>');
    const steps = rep.opts.checks && v.checks.length ? `<ul class="rp-steps">${v.checks.map(c => `<li class="${c.done ? 'ok' : ''}">${htmlEsc(c.t)}</li>`).join('')}</ul>` : '';
    const notes = rep.opts.notes && v.notes ? `<div class="rp-notes">${htmlEsc(v.notes).replace(/\n/g, '<br>')}</div>` : '';
    const due = v.doneAt ? `Done ${fmtDate(v.doneAt)}` : v.due ? fmtDate(v.due) : '';
    return `<tr class="${v.done ? 'rp-done' : ''}"><td><span class="rp-pri p${v.pri}">${htmlEsc(v.priLabel)}</span></td><td><div class="rp-t">${htmlEsc(v.title)}</div>${sub ? `<div class="rp-sub">${sub}</div>` : ''}${steps}${notes}</td><td class="rp-whos">${v.who.length ? v.who.map(chip).join('') : '<span class="rp-none">Unassigned</span>'}</td><td>${htmlEsc(v.cat)}</td><td class="rp-st s-${v.status}">${htmlEsc(v.statusLabel)}</td><td class="rp-due${v.late ? ' late' : ''}">${htmlEsc(due)}${v.late ? '<span>Past due</span>' : ''}</td></tr>`;
  };
  const sections = [...rep.groups, ...(rep.recent.length ? [['Completed in the last 30 days', rep.recent]] : [])];
  const body = sections.map(([name, list]) => `${name && sections.length > 1 ? `<tbody class="rp-g"><tr><th colspan="6">${rep.byPerson && rep.colorOf[name] ? `<i class="rp-dot" style="--c:${htmlEsc(rep.colorOf[name])}"></i>` : ''}${htmlEsc(name)} <span>${list.length}</span></th></tr></tbody>` : ''}<tbody>${list.map(row).join('')}</tbody>`).join('');
  return `<header class="rp-head"><div><div class="rp-kicker">${htmlEsc(rep.client)}</div><h1>${htmlEsc(rep.reportName)}</h1><p>${htmlEsc(rep.asOfLong)}</p></div><div class="rp-by">${rep.preparedBy ? `Prepared by<br><b>${htmlEsc(rep.preparedBy)}</b>` : ''}</div></header>
<div class="rp-sum">${rep.stats.map(([n, l, hot]) => `<div class="${hot ? 'hot' : ''}"><b>${n}</b><span>${htmlEsc(l)}</span></div>`).join('')}</div>
${rep.people.length ? `<div class="rp-people"><span class="rp-pl">Open items by person</span>${rep.people.map(([n, c]) => `<span class="rp-who big" style="--c:${htmlEsc(rep.colorOf[n] || '#5b6670')}">${htmlEsc(n)} <b>${c}</b></span>`).join('')}${rep.unassigned ? `<span class="rp-none">Unassigned <b>${rep.unassigned}</b></span>` : ''}</div>` : ''}
${sections.length ? `<table class="rp-tab"><thead><tr><th>Priority</th><th>Task</th><th>Assigned</th><th>Category</th><th>Status</th><th>Due</th></tr></thead>${body}</table>` : '<p>No tasks to show.</p>'}
<style>@page{@bottom-left{content:"${cssStr(rep.client + ' · ' + rep.reportName + ' · ' + rep.asOfLong)}";font:8pt Inter,sans-serif;color:#8a949c}@bottom-right{content:"Page " counter(page) " of " counter(pages);font:8pt Inter,sans-serif;color:#8a949c}}</style>`;
}
