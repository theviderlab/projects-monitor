// Selecting the focused window's project (D51): when focus comes back,
// this window's tree selects its own project.

import * as vscode from 'vscode';
import { WindowTreeTarget } from './core/catalog';
import { Node, SessionTreeProvider } from './tree';

export class WindowProjectReveal implements vscode.Disposable {
  /**
   * There is a selection pending: the window gained focus (or activated focused) and the
   * project could not be revealed yet (hidden view, or the tree does not show it yet). It is
   * discarded on focus loss or if the user selects something else.
   */
  private pending = vscode.window.state.focused;
  private lastFocused = vscode.window.state.focused;
  private readonly subs: vscode.Disposable[];

  constructor(
    private readonly view: vscode.TreeView<Node>,
    private readonly provider: SessionTreeProvider,
    private readonly target: () => WindowTreeTarget | null,
  ) {
    this.subs = [
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused === this.lastFocused) return; // other changes (e.g. `active`)
        this.lastFocused = s.focused;
        this.pending = s.focused;
        this.tryReveal();
      }),
      // `reveal` with the view hidden would open it: wait until it is visible.
      view.onDidChangeVisibility(() => this.tryReveal()),
      provider.onDidChangeTreeData(() => this.tryReveal()),
      // A selection (the user's or our own) clears what is pending.
      view.onDidChangeSelection(() => (this.pending = false)),
    ];
    this.tryReveal();
  }

  private tryReveal(): void {
    if (!this.pending || !this.view.visible || !vscode.window.state.focused) return;
    if (this.revealOwn(false)) this.pending = false;
  }

  /**
   * After jumping to another window with a click in the tree (D51): selects and focuses our own
   * project, so that on return the focus outline and the selection match. The
   * click left the keyboard in the tree, so `focus` does not take it from anyone.
   */
  afterTreeJump(): void {
    if (this.view.visible) this.revealOwn(true);
  }

  /** Is a project or group node this window's? */
  isOwn(node: { kind: 'project' | 'group'; key: string }): boolean {
    const t = this.target();
    return !!t && t.kind === node.kind && t.key === node.key;
  }

  private revealOwn(focus: boolean): boolean {
    const t = this.target();
    const node = t && this.provider.nodeFor(t);
    if (!node) return false;
    // Without `focus` it does not take the keyboard from the editor. If the tree changed in between, it does not matter.
    void Promise.resolve(this.view.reveal(node, { select: true, focus, expand: false })).catch(() => undefined);
    return true;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
  }
}
