// Markdown tooltips (architecture.md 7.3). Everything that comes from a session or a file (messages,
// paths, titles) goes in with appendText, which escapes Markdown and icons: an assistant
// message cannot inject links or commands. isTrusted stays false.

import * as vscode from 'vscode';

export class Tooltip {
  readonly md = new vscode.MarkdownString(undefined, true);
  private first = true;

  /** Header: icon + bold text. */
  heading(icon: string, text: string): this {
    this.md.appendMarkdown(`$(${icon}) **`);
    this.md.appendText(text);
    this.md.appendMarkdown('**');
    this.first = false;
    return this;
  }

  /** Separates the header from the body. */
  rule(): this {
    this.md.appendMarkdown('\n\n---\n\n');
    this.first = true;
    return this;
  }

  /** `Label: value` on its own line; does nothing if the value is empty. */
  field(label: string, value: string | null | undefined): this {
    if (!value) return this;
    this.newLine();
    this.md.appendMarkdown('**');
    this.md.appendText(label);
    this.md.appendMarkdown(':** ');
    this.md.appendText(value);
    return this;
  }

  /** Italic text with an optional icon. */
  note(text: string, icon?: string): this {
    this.newLine();
    if (icon) this.md.appendMarkdown(`$(${icon}) `);
    this.md.appendMarkdown('*');
    this.md.appendText(text);
    this.md.appendMarkdown('*');
    return this;
  }

  /** Plain text line with an optional icon. */
  line(text: string, icon?: string): this {
    this.newLine();
    if (icon) this.md.appendMarkdown(`$(${icon}) `);
    this.md.appendText(text);
    return this;
  }

  private newLine(): void {
    if (!this.first) this.md.appendMarkdown('  \n');
    this.first = false;
  }
}
