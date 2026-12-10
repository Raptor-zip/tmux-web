/** The three panes echo the split layout of a tmux session. */
export function WorkspaceBrand() {
  return <span className="workspace-brand" aria-label="tmux web">
    <span className="workspace-mark" aria-hidden="true"><i /><i /><i /></span>
    <span className="workspace-wordmark">tmux<span>web</span></span>
  </span>;
}

/** Decorative terminal panes for the launch and connection screens. */
export function WorkspaceArtwork() {
  return <div className="workspace-art" aria-hidden="true">
    <div className="art-grid" />
    <div className="art-pane art-pane-back" />
    <div className="art-pane art-pane-mid" />
    <div className="art-pane art-pane-front"><b>❯</b><i /></div>
  </div>;
}
