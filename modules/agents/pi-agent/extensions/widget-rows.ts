import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// pi wraps string-array widgets, so a long row eats the screen; a component keeps one line per row.
export class WidgetRows {
  // `right` is pinned to the last column of the first row: the model name sits on the row that has
  // empty space for it instead of on the status line below.
  constructor(
    private rows: string[],
    private right?: string,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const w = Math.max(1, width);
    const [first, ...rest] = this.rows;
    const rows = first === undefined ? this.rows : [this.pin(first, w), ...rest];
    return rows.map((row) => truncateToWidth(row, w, "…", true));
  }

  private pin(row: string, w: number): string {
    if (!this.right) return row;
    const rw = visibleWidth(this.right);
    // One column between the row and the pinned cell; with less than that the row keeps its text.
    const room = w - rw - 1;
    if (room < 1) return row;
    const head = truncateToWidth(row, room, "…", true);
    return head + " ".repeat(w - visibleWidth(head) - rw) + this.right;
  }
}
