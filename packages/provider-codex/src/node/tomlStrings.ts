const ESCAPES: Readonly<Record<string, string>> = {
  b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\',
};
const BARE_KEY = /[A-Za-z0-9_-]/u;
const FORBIDDEN = /[\x00-\x08\x0a-\x1f\x7f]/u;

export interface CodexTomlString {
  readonly text: string;
  readonly raw: string;
  readonly syntax: 'basic' | 'literal';
  readonly multiline: boolean;
}

/** Locates authored TOML strings in a document already accepted by smol-toml. */
export class TomlScanner {
  private at = 0;

  constructor(private readonly input: string) {}

  peek(ahead = 0): string | undefined { return this.input[this.at + ahead]; }
  starts(token: string): boolean { return this.input.startsWith(token, this.at); }
  take(token: string): boolean {
    if (!this.starts(token)) return false;
    this.at += token.length;
    return true;
  }
  need(token: string): void {
    if (!this.take(token)) this.fail();
  }
  fail(): never { throw new SyntaxError('Invalid TOML at offset ' + this.at); }
  spaces(): void { while (this.peek() === ' ' || this.peek() === '\t') this.at++; }
  newline(): boolean { return this.take('\r\n') || this.take('\n'); }

  comment(): void {
    if (!this.take('#')) return;
    for (let unit = this.peek(); unit !== undefined && unit !== '\n' && !this.starts('\r\n'); unit = this.peek()) {
      if (FORBIDDEN.test(unit)) this.fail();
      this.at++;
    }
  }

  blank(): void {
    do { this.spaces(); this.comment(); } while (this.newline());
  }

  private escape(): string {
    const code = this.peek();
    if (code === undefined) return this.fail();
    this.at++;
    if (code === 'e') return '\u001b';
    if (Object.hasOwn(ESCAPES, code)) return ESCAPES[code]!;
    const length = code === 'u' ? 4 : code === 'U' ? 8 : code === 'x' ? 2 : 0;
    const hex = this.input.slice(this.at, this.at + length);
    if (hex.length !== length || !/^[\da-fA-F]+$/u.test(hex)) return this.fail();
    const scalar = Number.parseInt(hex, 16);
    if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) return this.fail();
    this.at += length;
    return String.fromCodePoint(scalar);
  }

  string(key = false): CodexTomlString | undefined {
    const quote = this.peek();
    if (quote !== '"' && quote !== "'") return undefined;
    const syntax = quote === '"' ? 'basic' : 'literal';
    const multiline = !key && this.take(quote.repeat(3));
    if (multiline) this.newline();
    else this.at++;
    const start = this.at;
    const closing = multiline ? quote.repeat(3) : quote;
    let text = '';
    while (!this.starts(closing)) {
      if (multiline && this.newline()) { text += '\n'; continue; }
      const unit = this.peek();
      if (unit === undefined || FORBIDDEN.test(unit)) return this.fail();
      this.at++;
      if (syntax !== 'basic' || unit !== '\\') { text += unit; continue; }
      if (multiline && (this.starts('\n') || this.starts('\r\n') || this.peek() === ' ' || this.peek() === '\t')) {
        this.spaces();
        if (!this.newline()) this.fail();
        do { this.spaces(); } while (this.newline());
      } else {
        text += this.escape();
      }
    }
    if (multiline) {
      // One or two quotes may precede the closing triple; a longer run is invalid.
      for (let count = 0; count < 2 && this.starts(quote + closing); count++) {
        this.at++;
        text += quote;
      }
    }
    const raw = this.input.slice(start, this.at);
    this.need(closing);
    return { text, raw, syntax, multiline };
  }

  key(): string[] {
    const parts = [];
    do {
      this.spaces();
      const quoted = this.string(true);
      if (quoted !== undefined) parts.push(quoted.text);
      else {
        const start = this.at;
        while (BARE_KEY.test(this.peek() ?? '')) this.at++;
        if (start === this.at) this.fail();
        parts.push(this.input.slice(start, this.at));
      }
      this.spaces();
    } while (this.take('.'));
    return parts;
  }

  skipScalar(): void {
    while (this.peek() !== undefined && !/[,#\]}\r\n]/u.test(this.peek()!)) this.at++;
  }
}
