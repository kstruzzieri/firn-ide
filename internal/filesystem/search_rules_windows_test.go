package filesystem

import (
	"path/filepath"
	"testing"
)

// Opening a network path signs in to the server it names. A .git file comes
// with a folder, an unpacked archive say, so it must not choose the server.
func TestSearchRulesFollowNoGitFileToAServer(t *testing.T) {
	for _, target := range []string{"//127.0.0.1/share/repo", `\\127.0.0.1\share\repo`, `\\?\UNC\127.0.0.1\share\repo`, `\\.\pipe\repo`} {
		dir := t.TempDir()
		writeWithin(t, filepath.Join(dir, ".git"), "gitdir: "+target+"\n")
		r := searchRuleReader{fsys: NewOS()}
		if got := r.infoExclude(dir); got != "" {
			t.Errorf("gitdir %s led to %s", target, got)
		}
	}
}
