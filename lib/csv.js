'use strict';
// Small RFC4180-ish CSV parser (handles quotes, CRLF). Returns array of row arrays.
function parseCSV(text) {
  if (!text) return [];
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text) return [];
  // Fast unquoted path: avoids char-by-char string concatenation while matching exact line/field semantics.
  if (text.indexOf('"') === -1) {
    const lines = text.indexOf('\r') === -1 ? text.split('\n') : text.split(/\r\n|\r|\n/);
    let len = lines.length;
    if (len > 0 && lines[len - 1] === '') len--;
    const rows = new Array(len);
    for (let i = 0; i < len; i++) rows[i] = lines[i].split(',');
    return rows;
  }
  const rows = []; let row = []; let field = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
module.exports = { parseCSV };
