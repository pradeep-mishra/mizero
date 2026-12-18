import stringWidth from "string-width";

export type Size = { at: number; cols: number; rows: number };
type Row = { cells: string[]; soft: boolean };

export function emulate(raw: string, end: number, sizes: Size[]) {
  let cols = sizes[0]!.cols;
  let rows = sizes[0]!.rows;
  let buffer: Row[] = [{ cells: [], soft: false }];
  let top = 0;
  let y = 0;
  let x = 0;
  let next = 1;
  let offset = 0;
  const lineDown = (soft: boolean) => {
    y++;
    buffer[y] ??= { cells: [], soft: false };
    if (soft) buffer[y]!.soft = true;
    if (y - top >= rows) top++;
  };
  const reflow = (newCols: number, newRows: number) => {
    const logical: { cells: (string | undefined)[]; parts: number; cursor?: number }[] = [];
    buffer.forEach((row, i) => {
      if (!row.soft || !logical.length) logical.push({ cells: [], parts: 0 });
      const line = logical.at(-1)!;
      line.cells.length = line.parts * cols;
      if (i === y) line.cursor = line.parts * cols + x;
      line.cells.push(...Array.from({ length: row.cells.length }, (_, j) => row.cells[j]));
      line.parts++;
    });
    const rebuilt: Row[] = [];
    let newY = 0;
    let newX = 0;
    for (const line of logical) {
      while (line.cells.length > (line.cursor ?? 0) && [undefined, " "].includes(line.cells.at(-1))) line.cells.pop();
      while (line.cursor !== undefined && line.cells.length < line.cursor) line.cells.push(" ");
      rebuilt.push({ cells: [], soft: false });
      line.cells.forEach((cell, j) => {
        if (cell === "") return;
        const width = stringWidth(cell ?? " ") || 1;
        if (rebuilt.at(-1)!.cells.length + width > newCols) rebuilt.push({ cells: [], soft: true });
        if (j === line.cursor) [newY, newX] = [rebuilt.length - 1, rebuilt.at(-1)!.cells.length];
        rebuilt.at(-1)!.cells.push(cell ?? " ");
        if (width === 2) rebuilt.at(-1)!.cells.push("");
      });
      if (line.cursor !== undefined && line.cursor >= line.cells.length) [newY, newX] = [rebuilt.length - 1, rebuilt.at(-1)!.cells.length];
    }
    buffer = rebuilt;
    y = newY;
    x = Math.min(newX, newCols);
    cols = newCols;
    rows = newRows;
    top = Math.max(0, Math.min(y, buffer.length - rows));
  };
  for (const [piece, params = "", command] of raw.matchAll(/\x1b\[([?>\d;]*)([A-Za-z])|[\s\S]/gu)) {
    while (next < sizes.length && sizes[next]!.at <= offset) {
      reflow(sizes[next]!.cols, sizes[next]!.rows);
      next++;
    }
    if (offset >= end) break;
    offset += Buffer.byteLength(piece);
    const count = Number(params) || 1;
    if (command && !["m", "h", "l"].includes(command)) x = Math.min(x, cols - 1);
    if (command === "A") y = Math.max(top, y - count);
    else if (command === "B") for (let i = 0; i < count && y < top + rows - 1; i++) lineDown(false);
    else if (command === "C") x = Math.min(cols - 1, x + count);
    else if (command === "D") x = Math.max(0, x - count);
    else if (command === "G") x = Math.min(cols - 1, count - 1);
    else if (command === "K") buffer[y]!.cells.length = params === "2" ? 0 : Math.min(x, buffer[y]!.cells.length);
    else if (command === "J") {
      buffer[y]!.cells.length = Math.min(x, buffer[y]!.cells.length);
      buffer.length = y + 1;
    } else if (command === "L") {
      for (let i = 0; i < count; i++) buffer.splice(y, 0, { cells: [], soft: false });
      if (buffer.length > top + rows) buffer.length = top + rows;
    } else if (command === "M") {
      buffer.splice(y, count);
      buffer[y] ??= { cells: [], soft: false };
    } else if (command) continue;
    else if (piece === "\r") x = 0;
    else if (piece === "\n") lineDown(false);
    else if (piece === "\b") x = Math.max(0, x - 1);
    else {
      const width = stringWidth(piece);
      if (!width) continue;
      if (x + width > cols) {
        x = 0;
        lineDown(true);
      }
      buffer[y]!.cells[x] = piece;
      if (width === 2) buffer[y]!.cells[x + 1] = "";
      x += width;
    }
  }
  for (; next < sizes.length; next++) reflow(sizes[next]!.cols, sizes[next]!.rows);
  const lines = buffer.map((row) => Array.from(row.cells, (c) => c ?? " ").join("").trimEnd());
  while (lines.length && lines.at(-1) === "") lines.pop();
  return { lines, cols, rows, top };
}
