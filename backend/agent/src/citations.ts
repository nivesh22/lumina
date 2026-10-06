/**
 * Drops any [n] that is not in the sources list as tokens stream, so a dangling citation
 * never reaches the client. Holds back an unfinished "[12" until it closes.
 */
export class CitationFilter {
  private buf = '';
  constructor(private readonly valid: (n: number) => boolean) {}

  push(text: string): string {
    this.buf += text;
    let out = '';
    while (this.buf) {
      const i = this.buf.indexOf('[');
      if (i === -1) {
        out += this.buf;
        this.buf = '';
        break;
      }
      out += this.buf.slice(0, i);
      this.buf = this.buf.slice(i);
      const m = /^\[(\d{1,3})\]/.exec(this.buf);
      if (m) {
        if (this.valid(Number(m[1]))) out += m[0];
        this.buf = this.buf.slice(m[0].length);
      } else if (/^\[\d{0,3}$/.test(this.buf)) {
        break;
      } else {
        out += '[';
        this.buf = this.buf.slice(1);
      }
    }
    return out;
  }

  flush(): string {
    const rest = this.buf;
    this.buf = '';
    return rest;
  }
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)) || 'unknown error';
export const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
