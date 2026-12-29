const TABLE_MAX_ROWS = 100;
const TABLE_MAX_COLS = 20;

export const TABLE_SOFT_LIMIT_MESSAGE =
  'Table exceeds recommended size (100 rows × 20 columns)';

interface TableLimitResult {
  exceeded: boolean;
  message?: string;
  rows: number;
  cols: number;
}

export function checkTableLimits(rows: number, cols: number): TableLimitResult {
  const exceeded = rows > TABLE_MAX_ROWS || cols > TABLE_MAX_COLS;
  return {
    exceeded,
    message: exceeded ? TABLE_SOFT_LIMIT_MESSAGE : undefined,
    rows,
    cols,
  };
}
