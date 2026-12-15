package filesystem

import (
	"path/filepath"
	"testing"
)

// Opening a network path signs in to the server it names. A .git file comes
// with a folder, an unpacked archive say, so it must not choose the server.
// Another drive is fine: a linked worktree may be on one.
func TestSearchRulesFollowNoGitFileToAServer(t *testing.T) {
	for _, target := range []string{
		"//127.0.0.1/share/repo", `\\127.0.0.1\share\repo`, `\\?\UNC\127.0.0.1\share\repo`, `\\.\pipe\repo`,
		`\??\UNC\127.0.0.1\share\repo`, `\??\GLOBALROOT\Device\Mup\127.0.0.1\share\repo`,
	} {
		dir := t.TempDir()
		writeWithin(t, filepath.Join(dir, ".git"), "gitdir: "+target+"\n")
		r := searchRuleReader{fsys: NewOS()}
		if got := r.infoExclude(dir); got != "" {
			t.Errorf("gitdir %s led to %s", target, got)
		}
	}
	dir := t.TempDir()
	writeWithin(t, filepath.Join(dir, ".git"), "gitdir: Q:/repo/.git/worktrees/side\n")
	r := searchRuleReader{fsys: NewOS()}
	if got, want := r.infoExclude(dir), `Q:\repo\.git\worktrees\side\info\exclude`; got != want {
		t.Errorf("another drive: got %q, want %q", got, want)
	}
}
